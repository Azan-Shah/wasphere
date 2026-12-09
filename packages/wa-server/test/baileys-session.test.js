const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: flushEvents } = require('node:timers/promises');
const { Boom } = require('@hapi/boom');
const { BaileysAdapter } = require('../dist/whatsapp/baileys.adapter');

const pong = { tag: 'iq', attrs: { type: 'result' } };

function attachSocket(adapter, overrides = {}) {
  const socket = {
    ws: { isOpen: true },
    query: async () => pong,
    sendMessage: async () => ({ key: { id: 'sent-id' } }),
    end(error) {
      socket.ws.isOpen = false;
      void adapter.handleConnectionUpdate('test', socket, {
        connection: 'close',
        lastDisconnect: { error, date: new Date() },
      });
    },
    ...overrides,
  };
  adapter.sessions.set('test', socket);
  return socket;
}

function setup() {
  const events = [];
  const adapter = new BaileysAdapter({ fire: async (...args) => { events.push(args); } });
  adapter.sessionInfo.set('test', {
    id: 'test', status: 'connecting', retryCount: 0, lastDisconnectReason: null,
  });
  adapter.sessionConfigs.set('test', { random_delay_min_ms: 0, random_delay_max_ms: 0 });
  return { adapter, events };
}

test('405 ends the session, clears its QR and exposes a structured offline send error', async () => {
  const events = [];
  const adapter = new BaileysAdapter({ fire: async (...args) => { events.push(args); } });
  const socket = {};
  adapter.sessions.set('test', socket);
  adapter.sessionInfo.set('test', {
    id: 'test', status: 'qr_ready', retryCount: 0, lastDisconnectReason: null,
    qrCode: 'old-code', qrExpiresAt: new Date(Date.now() + 60_000),
  });

  await adapter.handleConnectionUpdate('test', socket, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 405, payload: { error: 'untrusted details' } } } },
  });
  const session = adapter.getSessionInfo('test');
  assert.equal(session.status, 'failed');
  assert.equal(session.lastDisconnectCode, 405);
  assert.match(session.lastError, /Check the WA Server version/);
  assert.equal(session.qrCode, undefined);
  assert.equal(adapter.reconnectTimers.has('test'), false);
  assert.equal(events[0][0], 'session.failed');
  assert.equal(events[0][2].lastDisconnectCode, 405);

  await assert.rejects(
    adapter.sendText('test', '12345', 'example'),
    (err) => err.getStatus() === 503 && err.getResponse().status === 'failed' &&
      err.getResponse().error === 'SESSION_NOT_CONNECTED',
  );
  await assert.rejects(adapter.sendText('missing', '12345', 'example'), { status: 404 });
});

test('an obsolete socket cannot change a replacement session state', async () => {
  const adapter = new BaileysAdapter({ fire: async () => assert.fail('Unexpected event') });
  adapter.sessions.set('test', {});
  adapter.sessionInfo.set('test', { id: 'test', status: 'connected', retryCount: 0 });
  await adapter.handleConnectionUpdate('test', {}, { connection: 'close' });
  assert.equal(adapter.getSessionInfo('test').status, 'connected');
});

test('reports connected only after a tagged reply and retains the last disconnect after recovery', async (t) => {
  const { adapter, events } = setup();
  t.after(() => adapter.clearSocketProbeTimer('test'));
  const disconnectedAt = new Date('2026-12-08T07:16:00Z');
  adapter.sessionInfo.set('test', {
    ...adapter.sessionInfo.get('test'),
    lastDisconnectCode: 428,
    lastDisconnectAt: disconnectedAt,
    lastDisconnectReason: 'Precondition Required',
    lastError: 'Precondition Required',
    retryCount: 2,
  });
  let reply;
  const socket = attachSocket(adapter, {
    query: (node, timeout) => {
      assert.equal(node.attrs.xmlns, 'w:p');
      assert.equal(node.content[0].tag, 'ping');
      assert.equal(timeout, 8_000);
      return new Promise((resolve) => { reply = resolve; });
    },
  });

  const opening = adapter.handleConnectionUpdate('test', socket, { connection: 'open' });
  assert.equal(adapter.getSessionInfo('test').status, 'connecting');
  assert.equal(events.length, 0);
  await assert.rejects(adapter.sendText('test', '12345', 'example'), { status: 503 });
  reply(pong);
  await opening;

  const info = adapter.getAllSessions()[0];
  assert.equal(info.status, 'connected');
  assert.ok(info.lastSocketAckAt instanceof Date);
  assert.equal(info.lastDisconnectCode, 428);
  assert.equal(info.lastDisconnectAt, disconnectedAt);
  assert.equal(info.retryCount, 0);
  assert.equal(info.lastError, null);
  assert.equal(events[0][0], 'session.connected');
  assert.equal((await adapter.sendText('test', '12345', 'example')).messageId, 'sent-id');
});

test('a silent peer on an open socket triggers recovery and stops sending until the replacement answers', async (t) => {
  const { adapter, events } = setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => adapter.clearSocketProbeTimer('test'));
  const firstSocket = attachSocket(adapter);
  await adapter.handleConnectionUpdate('test', firstSocket, { connection: 'open' });
  const lastAck = adapter.getSessionInfo('test').lastSocketAckAt;
  firstSocket.query = (_node, timeout) => new Promise((_, reject) => {
    setTimeout(() => reject(new Boom('Timed Out', { statusCode: 408 })), timeout);
  });

  const startSocket = t.mock.method(adapter, 'startSocket', async () => {
    const replacement = attachSocket(adapter);
    await adapter.handleConnectionUpdate('test', replacement, { connection: 'open' });
  });
  t.mock.timers.tick(20_000);
  t.mock.timers.tick(8_000);
  await flushEvents();

  const offline = adapter.getSessionInfo('test');
  assert.equal(offline.status, 'disconnected');
  assert.equal(offline.lastDisconnectCode, 408);
  assert.equal(offline.lastSocketAckAt, lastAck);
  assert.equal(firstSocket.ws.isOpen, false);
  assert.equal(offline.retryCount, 1);
  await assert.rejects(adapter.sendText('test', '12345', 'example'), (err) =>
    err.getStatus() === 503 && err.getResponse().error === 'SESSION_NOT_CONNECTED' &&
    /Reconnecting automatically/.test(err.getResponse().message));

  t.mock.timers.tick(5_000);
  await flushEvents();
  const recovered = adapter.getSessionInfo('test');
  assert.equal(startSocket.mock.callCount(), 1);
  assert.equal(recovered.status, 'connected');
  assert.equal(recovered.retryCount, 0);
  assert.equal(recovered.lastDisconnectCode, 408);
  assert.notEqual(recovered.lastSocketAckAt, lastAck);
  assert.deepEqual(events.map(([event]) => event), ['session.connected', 'session.disconnected', 'session.connected']);
});

test('an exhausted reconnect stays failed when the open socket does not answer', async () => {
  const { adapter, events } = setup();
  adapter.sessionInfo.get('test').retryCount = Number(process.env.MAX_RECONNECT_ATTEMPTS ?? '5') - 1;
  const unresponsive = attachSocket(adapter, { query: async () => { throw new Error('No reply'); } });
  await adapter.handleConnectionUpdate('test', unresponsive, { connection: 'open' });
  const info = adapter.getSessionInfo('test');
  assert.equal(info.status, 'failed');
  assert.match(info.lastError, /Reconnect attempts exhausted/);
  assert.equal(info.lastSocketAckAt, undefined);
  assert.equal(adapter.reconnectTimers.size, 0);
  assert.deepEqual(events.map(([event]) => event), ['session.failed']);
});

test('a late probe failure cannot disconnect a replacement socket', async (t) => {
  const { adapter, events } = setup();
  t.after(() => adapter.clearSocketProbeTimer('test'));
  let rejectProbe;
  const old = attachSocket(adapter, {
    query: () => new Promise((_, reject) => { rejectProbe = reject; }),
    end: () => assert.fail('An obsolete probe touched its old socket'),
  });
  const oldOpen = adapter.handleConnectionUpdate('test', old, { connection: 'open' });
  const replacement = attachSocket(adapter);
  await adapter.handleConnectionUpdate('test', replacement, { connection: 'open' });
  rejectProbe(new Error('No reply'));
  await oldOpen;
  assert.equal(adapter.sessions.get('test'), replacement);
  assert.equal(adapter.getSessionInfo('test').status, 'connected');
  assert.deepEqual(events.map(([event]) => event), ['session.connected']);
});

test('in-flight sends share a timeout probe and surface a lost socket as 503', async (t) => {
  const { adapter } = setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = attachSocket(adapter);
  await adapter.handleConnectionUpdate('test', socket, { connection: 'open' });
  const timedOut = new Boom('Timed Out', { statusCode: 408 });
  socket.sendMessage = async () => { throw timedOut; };
  let rejectProbe;
  const query = t.mock.method(socket, 'query', () => new Promise((_, reject) => { rejectProbe = reject; }));
  const first = adapter.sendText('test', '12345', 'first');
  const second = adapter.sendText('test', '12345', 'second');
  const offline = (err) => err.getStatus() === 503 && err.getResponse().error === 'SESSION_NOT_CONNECTED';
  const outcomes = Promise.all([assert.rejects(first, offline), assert.rejects(second, offline)]);
  await flushEvents();
  assert.equal(query.mock.callCount(), 1);
  rejectProbe(timedOut);
  await outcomes;
  assert.equal(adapter.getSessionInfo('test').status, 'disconnected');
  assert.equal(adapter.reconnectTimers.size, 1);
});

test('a request timeout on a responsive connection and an internal error remain distinguishable', async (t) => {
  const { adapter } = setup();
  t.after(() => adapter.clearSocketProbeTimer('test'));
  const socket = attachSocket(adapter);
  await adapter.handleConnectionUpdate('test', socket, { connection: 'open' });
  socket.sendMessage = async () => { throw new Boom('Timed Out', { statusCode: 408 }); };
  await assert.rejects(adapter.sendText('test', '12345', 'example'), (err) =>
    err.getStatus() === 503 && err.getResponse().error === 'WA_REQUEST_TIMEOUT');
  assert.equal(adapter.getSessionInfo('test').status, 'connected');
  assert.equal(adapter.reconnectTimers.size, 0);

  const fault = new TypeError('Internal send fault');
  socket.sendMessage = async () => { throw fault; };
  await assert.rejects(adapter.sendText('test', '12345', 'example'), (err) => err === fault);
});

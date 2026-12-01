const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BaileysAdapter } = require('../dist/whatsapp/baileys.adapter');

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

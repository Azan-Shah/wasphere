const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { ProxyService } = require('../dist/workspaces/proxy.service');

async function listen(t, server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startProxy(t, upstream, timeouts) {
  const target = await listen(t, http.createServer(upstream));
  const keys = ['CONNECT', 'RESPONSE', 'READ'].map((phase) => `WA_PROXY_${phase}_TIMEOUT_MS`);
  const prior = keys.map((key) => process.env[key]);
  keys.forEach((key, index) => { process.env[key] = String(timeouts[index]); });
  let service;
  try {
    service = new ProxyService({
      async getDecryptedToken() { return { waServerUrl: target, token: 'upstream-token' }; },
    });
  } finally {
    keys.forEach((key, index) => {
      if (prior[index] === undefined) delete process.env[key];
      else process.env[key] = prior[index];
    });
  }
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '10mb' }));
  app.all('/proxy/*', (req, res, next) => {
    req.rawBody = req.body;
    void service.proxy('user', 'workspace', req.params[0], req, res).catch(next);
  });
  return listen(t, http.createServer(app));
}

test('response-header wait is separate from the connection timeout', async (t) => {
  const payload = JSON.stringify({ document: 'x'.repeat(4_760_000) });
  const base = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.headers['x-api-token'], 'upstream-token');
    assert.equal(Buffer.concat(chunks).toString(), payload);
    setTimeout(() => {
      res.setHeader('x-api-token', 'redact-me');
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"messageId":"sent"}');
    }, 200);
  }, [125, 2500, 1000]);

  for (let i = 0; i < 2; i++) {
    const res = await fetch(`${base}/proxy/api/sessions/fake/messages/document`, {
      method: 'POST',
      body: payload,
      headers: { 'content-type': 'application/json', 'x-api-token': 'browser-token' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('x-api-token'), null);
    assert.deepEqual(await res.json(), { messageId: 'sent' });
  }
});

test('connected WA Server with no response headers returns a structured 504', async (t) => {
  const base = await startProxy(t, (req) => req.resume(), [1000, 75, 1000]);
  const res = await fetch(`${base}/proxy/api/sessions/fake/messages/document`);
  assert.equal(res.status, 504);
  assert.deepEqual(await res.json(), { error: 'WA_SERVER_TIMEOUT' });
});

test('stalled body closes the partial response', async (t) => {
  const base = await startProxy(t, (_req, res) => {
    res.writeHead(200, { 'content-length': '4' });
    res.write('x');
  }, [1000, 1000, 75]);
  const res = await fetch(`${base}/proxy/api/sessions/fake/messages/document`);
  assert.equal(res.status, 200);
  await assert.rejects(res.text());
});

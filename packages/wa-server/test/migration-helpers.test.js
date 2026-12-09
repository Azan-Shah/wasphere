const { test } = require('node:test');
const assert = require('node:assert/strict');
const { senderAddress, sameChat } = require('../dist/whatsapp/message-address');
const { reserveSendSlot } = require('../dist/whatsapp/send-pacing');
const { sanitizeReceipt } = require('../dist/webhooks/sanitize-message');

test('alternate phone identifies the direct chat and never replaces a group chat ID', () => {
  const key = { remoteJid: '90101@lid', remoteJidAlt: '60123456789:2@s.whatsapp.net' };
  assert.deepEqual(senderAddress(key), {
    senderPn: '60123456789@s.whatsapp.net', senderLid: '90101@lid',
    senderJid: '60123456789@s.whatsapp.net', isGroup: false,
  });
  assert.equal(sameChat(key, { remoteJid: '60123456789@s.whatsapp.net' }), true);
  const group = { remoteJid: '123@g.us', participant: '90101@lid', participantAlt: key.remoteJidAlt };
  assert.equal(senderAddress(group).senderPn, '60123456789@s.whatsapp.net');
  assert.equal(sameChat(group, key), false);
  assert.equal(senderAddress({ remoteJid: '90101@lid' }).senderPn, null);
});

test('receipt publisher keeps the public array shape for both upstream forms', () => {
  const key = { id: 'm1', remoteJid: '90101@lid', fromMe: true };
  const receipt = { userJid: '90101@lid', receiptTimestamp: 10, readTimestamp: 20, playedTimestamp: 25 };
  const expected = sanitizeReceipt({ key, userReceipt: [receipt] });
  assert.deepEqual(sanitizeReceipt({ key, receipt }), expected);
  assert.deepEqual(expected.userReceipt, [receipt]);
});

test('parallel send reservations respect one slot per rolling minute', async () => {
  let current = 0;
  let window = [current];
  let completed = 0;
  const pending = [];
  const reserve = () => reserveSendSlot(() => window, (active) => { window = active; },
    () => 1, () => {}, () => current, (delay) => new Promise((resolve) => pending.push({ delay, resolve })))
    .then(() => { completed++; });
  const work = [reserve(), reserve(), reserve()];

  for (let i = 1; i <= 3; i++) {
    current = i * 60_000;
    for (const { delay, resolve } of pending.splice(0)) {
      assert.equal(delay, 60_000);
      resolve();
    }
    await new Promise(setImmediate);
    assert.equal(completed, i);
    assert.deepEqual(window, [current]);
  }
  await Promise.all(work);
});

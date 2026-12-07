import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginMessageEndpoint, sendTelegramMessage } from '../dist/telegram.js';

test('endpoint: only https NTFC_URL is accepted', () => {
  assert.equal(loginMessageEndpoint({}), null);
  assert.equal(loginMessageEndpoint({ NTFC_URL: '' }), null);
  assert.equal(loginMessageEndpoint({ NTFC_URL: 'http://mssge.ru/api/send-message/k' }), null);
  assert.equal(loginMessageEndpoint({ NTFC_URL: ' https://mssge.ru/api/send-message/k ' }), 'https://mssge.ru/api/send-message/k');
});

test('send: without NTFC_URL fails closed and does not call fetch', async () => {
  const saved = { url: process.env.NTFC_URL, fetch: globalThis.fetch };
  delete process.env.NTFC_URL;
  let called = false;
  globalThis.fetch = async () => { called = true; return new Response('{}'); };
  try {
    assert.equal(await sendTelegramMessage(undefined, '1', 'hi'), false);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.url !== undefined) process.env.NTFC_URL = saved.url;
  }
});

test('send: posts {message} to NTFC_URL', async () => {
  const saved = { url: process.env.NTFC_URL, fetch: globalThis.fetch };
  process.env.NTFC_URL = 'https://mssge.ru/api/send-message/testkey';
  let got;
  globalThis.fetch = async (url, init) => { got = { url, body: JSON.parse(init.body) }; return new Response('{"success":true}'); };
  try {
    assert.equal(await sendTelegramMessage(undefined, '1', 'login link'), true);
    assert.equal(got.url, 'https://mssge.ru/api/send-message/testkey');
    assert.deepEqual(got.body, { message: 'login link' });
    globalThis.fetch = async () => new Response('{"error":"Unauthorized"}', { status: 401 });
    assert.equal(await sendTelegramMessage(undefined, '1', 'x'), false);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.NTFC_URL; else process.env.NTFC_URL = saved.url;
  }
});

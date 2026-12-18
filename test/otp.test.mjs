import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOtpStore, normalizeCode } from '../dist/otp.js';
import { formatLoginMessage } from '../dist/telegram.js';

const MIN = 60_000;

test('otp: correct code logs in as that chat, once', () => {
  const store = createOtpStore(5 * MIN);
  const { attemptId, codes } = store.start(['111', '222']);
  assert.equal(codes.size, 2);
  assert.notEqual(codes.get('111'), codes.get('222'));
  assert.deepEqual(store.verify(attemptId, codes.get('222')), { status: 'ok', chatId: '222' });
  // Burned after success, the other chat's code too.
  assert.deepEqual(store.verify(attemptId, codes.get('111')), { status: 'expired' });
});

test('otp: codes are 6 digits', () => {
  const store = createOtpStore(5 * MIN);
  for (let i = 0; i < 50; i++) {
    const { codes } = store.start(['1']);
    assert.match(codes.get('1'), /^\d{6}$/);
  }
});

test('otp: code only works with the attempt (browser) that requested it', () => {
  const store = createOtpStore(5 * MIN);
  const a = store.start(['111']);
  const b = store.start(['111']);
  assert.equal(store.verify(b.attemptId, a.codes.get('111')).status, a.codes.get('111') === b.codes.get('111') ? 'ok' : 'invalid');
  assert.deepEqual(store.verify(undefined, a.codes.get('111')), { status: 'expired' });
  assert.deepEqual(store.verify('made-up', a.codes.get('111')), { status: 'expired' });
});

test('otp: wrong guesses count down, then the attempt locks', () => {
  const store = createOtpStore(5 * MIN, 3);
  const { attemptId, codes } = store.start(['111']);
  const wrong = codes.get('111') === '000000' ? '000001' : '000000';
  assert.deepEqual(store.verify(attemptId, wrong), { status: 'invalid', attemptsLeft: 2 });
  assert.deepEqual(store.verify(attemptId, wrong), { status: 'invalid', attemptsLeft: 1 });
  assert.deepEqual(store.verify(attemptId, wrong), { status: 'locked' });
  // Even the right code is useless after the lock.
  assert.deepEqual(store.verify(attemptId, codes.get('111')), { status: 'expired' });
});

test('otp: expired code is rejected', async () => {
  const store = createOtpStore(1);
  const { attemptId, codes } = store.start(['111']);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(store.verify(attemptId, codes.get('111')), { status: 'expired' });
});

test('otp: normalizeCode accepts 6 digits with spaces or dashes only', () => {
  assert.equal(normalizeCode('123456'), '123456');
  assert.equal(normalizeCode(' 123 456 '), '123456');
  assert.equal(normalizeCode('123-456'), '123456');
  assert.equal(normalizeCode('12345'), null);
  assert.equal(normalizeCode('1234567'), null);
  assert.equal(normalizeCode('12a456'), null);
  assert.equal(normalizeCode(123456), null);
  assert.equal(normalizeCode(undefined), null);
});

test('login message: code, host, IP and UA, no link', () => {
  const text = formatLoginMessage('My App', 'myapp.example.com', '042137', '1.2.3.4', 'Firefox', 'Berlin, Germany');
  assert.equal(text, [
    '🔐 My App: код входа 042137',
    '',
    'Только для myapp.example.com. Действует 5 минут, один раз. Никому не пересылайте.',
    '',
    '📍 IP: 1.2.3.4 (Berlin, Germany)',
    '🌐 Firefox',
  ].join('\n'));
  assert.doesNotMatch(text, /https?:\/\//);
});

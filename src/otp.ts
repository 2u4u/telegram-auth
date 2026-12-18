import crypto from 'node:crypto';

// One-time login codes typed into the browser that asked for them.
// Each login attempt gets a random id (kept in an HttpOnly cookie) and one
// 6-digit code per recipient chat. Only SHA-256(attemptId:code) is stored.
// A code works once, for ttlMs, and the whole attempt burns after maxAttempts
// wrong guesses, so guessing has ~maxAttempts / 1e6 odds per requested code.

export type OtpVerifyResult =
  | { status: 'ok'; chatId: string }
  | { status: 'invalid'; attemptsLeft: number }
  | { status: 'expired' }
  | { status: 'locked' };

interface Attempt {
  codes: { chatId: string; hash: Buffer }[];
  expiresAt: number;
  failures: number;
}

function hashCode(attemptId: string, code: string): Buffer {
  return crypto.createHash('sha256').update(`${attemptId}:${code}`).digest();
}

export function normalizeCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

export function createOtpStore(ttlMs: number, maxAttempts = 5) {
  const attempts = new Map<string, Attempt>();

  /** Starts an attempt; returns its id and a fresh code per chat. */
  function start(chatIds: string[]): { attemptId: string; codes: Map<string, string> } {
    cleanup();
    const attemptId = crypto.randomBytes(32).toString('base64url');
    const codes = new Map<string, string>();
    const used = new Set<string>();
    for (const chatId of chatIds) {
      let code: string;
      do { code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0'); } while (used.has(code));
      used.add(code);
      codes.set(chatId, code);
    }
    attempts.set(attemptId, {
      codes: [...codes].map(([chatId, code]) => ({ chatId, hash: hashCode(attemptId, code) })),
      expiresAt: Date.now() + ttlMs,
      failures: 0,
    });
    return { attemptId, codes };
  }

  function verify(attemptId: string | undefined, code: string): OtpVerifyResult {
    const attempt = attemptId ? attempts.get(attemptId) : undefined;
    if (!attemptId || !attempt) return { status: 'expired' };
    if (attempt.expiresAt < Date.now()) {
      attempts.delete(attemptId);
      return { status: 'expired' };
    }
    const candidate = hashCode(attemptId, code);
    // Compare against every chat's code without early exit.
    let match: string | null = null;
    for (const c of attempt.codes) {
      if (crypto.timingSafeEqual(c.hash, candidate) && match === null) match = c.chatId;
    }
    if (match !== null) {
      attempts.delete(attemptId);
      return { status: 'ok', chatId: match };
    }
    attempt.failures++;
    if (attempt.failures >= maxAttempts) {
      attempts.delete(attemptId);
      return { status: 'locked' };
    }
    return { status: 'invalid', attemptsLeft: maxAttempts - attempt.failures };
  }

  function cleanup(): void {
    const now = Date.now();
    for (const [id, a] of attempts) if (a.expiresAt < now) attempts.delete(id);
  }

  return { start, verify, cleanup };
}

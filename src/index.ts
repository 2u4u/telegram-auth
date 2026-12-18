import crypto from 'node:crypto';
import { Router, json, type Request, type Response, type NextFunction } from 'express';
import type { TelegramAuthConfig, TelegramAuth } from './types.js';
import { parseCookies } from './cookies.js';
import { createSessionManager } from './session.js';
import { createTokenStore } from './tokens.js';
import { createRateLimiter } from './rateLimit.js';
import { lookupGeo } from './geo.js';
import { getStaticBearerToken } from './staticToken.js';
import { broadcastLoginMessage, formatLoginMessage, sendTelegramMessage } from './telegram.js';
import { createOtpStore, normalizeCode } from './otp.js';

export type { TelegramAuthConfig, TelegramAuth } from './types.js';

const EXPIRED_HTML =
  '<html><body style="background:#0a0a0a;color:#999;font-family:system-ui;' +
  'display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
  '<div style="text-align:center">' +
  '<h2 style="color:#f87171">Link expired or already used</h2>' +
  '<p>Go back to <a href="/" style="color:#60a5fa">the app</a> to request a new one.</p>' +
  '</div></body></html>';

// Shown by GET /login/:token. Link-preview fetchers (Telegram builds a preview for every
// link it delivers) issue a GET before the user taps; if that GET consumed the one-time
// token, the user's own tap would always land on "expired". So GET only shows this page,
// and the token is consumed by the POST it submits. Preview bots neither run scripts nor
// submit forms; a real browser auto-submits, so the user still taps once.
const CONFIRM_HTML =
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">' +
  '<title>Signing in…</title></head>' +
  '<body style="background:#0a0a0a;color:#999;font-family:system-ui;' +
  'display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
  '<form method="post" style="text-align:center">' +
  '<h2 style="color:#e5e5e5;font-weight:500">Signing you in…</h2>' +
  '<button type="submit" style="margin-top:12px;padding:10px 22px;border:0;border-radius:10px;' +
  'background:#36995a;color:#fff;font:500 15px system-ui;cursor:pointer">Continue</button>' +
  '</form><script>document.forms[0].submit()</script></body></html>';

export function createTelegramAuth(config: TelegramAuthConfig): TelegramAuth {
  const {
    cookieName,
    botToken,
    chatIds,
    appUrl,
    appName = 'App',
    sessionMaxAge = 24 * 60 * 60_000,
    secureCookie = false,
    devBypass = false,
    tokenMaxAge = 2 * 60 * 60_000,
    rateLimit: rateLimitConfig = { max: 3, windowMs: 10 * 60_000 },
    geoLookup = true,
    staticTokens = [],
    onLoginRequest,
    onSessionCreated,
    onInvalidToken,
  } = config;

  const sessionSecret =
    config.sessionSecret ?? (() => {
      console.warn('[telegram-auth] sessionSecret not set — sessions will reset on restart');
      return crypto.randomBytes(32).toString('hex');
    })();

  const AUTH_ENABLED = chatIds.length > 0;
  const warnings = devBypass ? ['auth-dev-bypass-active'] : [];

  if (AUTH_ENABLED) {
    console.log(`[telegram-auth] enabled — login codes sent via managed message endpoint for ${chatIds.length} chat(s)`);
  } else {
    console.warn('[telegram-auth] not configured — set chatIds to enable login');
  }

  if (devBypass) {
    console.warn('[telegram-auth] WARNING: development auth bypass is active');
  }

  const session = createSessionManager(sessionSecret, cookieName, sessionMaxAge, secureCookie);
  const tokenStore = createTokenStore(tokenMaxAge);
  const rateLimiter = createRateLimiter(rateLimitConfig.max, rateLimitConfig.windowMs);
  const normalizedAppUrl = appUrl.replace(/\/$/, '');
  const appHost = (() => { try { return new URL(normalizedAppUrl).host; } catch { return normalizedAppUrl; } })();

  // One-time codes: 5 min, 5 wrong guesses per code, 10 guesses / 10 min per IP.
  // The attempt id lives in an HttpOnly cookie, so a code only works in the
  // browser that requested it. Path matches where the router is mounted.
  const OTP_TTL_MS = 5 * 60_000;
  const otpStore = createOtpStore(OTP_TTL_MS, 5);
  const otpCookie = `${cookieName}_otp`;
  const otpSecure = secureCookie || normalizedAppUrl.startsWith('https://') ? '; Secure' : '';
  const verifyLimiter = createRateLimiter(10, 10 * 60_000);
  function setOtpCookie(res: Response, value: string, maxAgeSec: number): void {
    // append, not setHeader: session.set() may already have written Set-Cookie.
    res.append(
      'Set-Cookie',
      `${otpCookie}=${value}; Path=/api/auth; HttpOnly; SameSite=Strict${otpSecure}; Max-Age=${maxAgeSec}`,
    );
  }

  const tokenCleanupInterval = createTokenCleanupInterval({
    cleanup() { tokenStore.cleanup(); otpStore.cleanup(); },
  });

  function getSessionChatId(req: Request): string | null {
    const cookies = parseCookies(req.headers.cookie);
    const result = session.validate(cookies[cookieName]);
    return result.valid ? result.chatId : null;
  }

  function hasValidSession(req: Request): boolean {
    if (devBypass) {
      console.warn('[telegram-auth] WARNING: development auth bypass accepted request');
      return true;
    }
    if (getSessionChatId(req) !== null) return true;
    const staticToken = getStaticBearerToken(req);
    if (staticTokens.length > 0 && staticToken !== null) return staticTokens.includes(staticToken);
    return false;
  }

  function requireSession(req: Request, res: Response, next: NextFunction): void {
    if (hasValidSession(req)) { next(); return; }
    res.status(401).json({ error: 'Unauthorized' });
  }

  async function sendLoginLink(chatId: string): Promise<string> {
    tokenStore.cleanup();
    const token = tokenStore.generate(chatId);
    const loginUrl = `${normalizedAppUrl}/api/auth/login/${token}`;
    const text = `🔐 ${appName} login link\n\n${loginUrl}\n\nValid for 2 hours. One-time use.`;
    const ok = await sendTelegramMessage(botToken, chatId, text);
    if (!ok) throw new Error(`Failed to send login link to chat ${chatId}`);
    return loginUrl;
  }

  const router = Router();

  // nginx auth_request subrequest — 200 = allow, 401 = deny
  router.get('/check', (req: Request, res: Response) => {
    res.sendStatus(hasValidSession(req) ? 200 : 401);
  });

  // Session status for frontend polling
  router.get('/status', (req: Request, res: Response) => {
    const authenticated = hasValidSession(req);

    res.json({
      auth: AUTH_ENABLED ? (authenticated ? 'authenticated' : 'required') : 'not-configured',
      authenticated,
      authEnabled: AUTH_ENABLED,
      warnings,
    });
  });

  // Send each chat its own one-time login code via Telegram
  router.post('/request', async (req: Request, res: Response) => {
    if (!AUTH_ENABLED) {
      res.status(503).json({ auth: 'not-configured', error: 'Auth not configured' });
      return;
    }

    const ip = rateLimiter.getIp(req);
    const ua = req.headers['user-agent'] ?? 'unknown';

    if (rateLimiter.isLimited(ip)) {
      console.warn(`[telegram-auth] rate-limited login request from ${ip}`);
      res.status(429).json({ error: 'Too many requests. Try again later.' });
      return;
    }

    const geo = geoLookup ? await lookupGeo(ip) : '';
    console.log(`[telegram-auth] login requested — IP: ${ip}${geo ? ` (${geo})` : ''} | UA: ${ua}`);

    tokenStore.cleanup();

    // Per recipient: its own code, typed into this browser, so the session
    // carries that recipient's chatId.
    const { attemptId, codes } = otpStore.start(chatIds);
    const buildMessage = (chatId: string) =>
      formatLoginMessage(appName, appHost, codes.get(chatId)!, ip, ua, geo);

    const sent = await broadcastLoginMessage(botToken, chatIds, buildMessage);

    if (sent === 0) {
      res.status(502).json({ error: 'Failed to send login code' });
      return;
    }

    setOtpCookie(res, attemptId, Math.floor(OTP_TTL_MS / 1000));
    onLoginRequest?.(ip, ua, geo);
    res.json({ ok: true });
  });

  // Verify the code typed into the browser that requested it → set session cookie
  router.post('/verify', json(), (req: Request, res: Response) => {
    if (!AUTH_ENABLED) {
      res.status(503).json({ auth: 'not-configured', error: 'Auth not configured' });
      return;
    }

    const ip = rateLimiter.getIp(req);
    const ua = req.headers['user-agent'] ?? 'unknown';
    if (verifyLimiter.isLimited(ip)) {
      console.warn(`[telegram-auth] rate-limited code verify from ${ip}`);
      res.status(429).json({ error: 'Too many attempts. Try again later.' });
      return;
    }
    const code = normalizeCode((req.body as { code?: unknown } | undefined)?.code);
    if (!code) { res.status(400).json({ error: 'Enter the 6-digit code.' }); return; }

    const attemptId = parseCookies(req.headers.cookie)[otpCookie];
    const result = otpStore.verify(attemptId, code);
    if (result.status === 'ok') {
      session.set(res, result.chatId);
      setOtpCookie(res, '', 0);
      console.log(`[telegram-auth] session created by code — chat ${result.chatId} | IP: ${ip} | UA: ${ua}`);
      onSessionCreated?.(ip, ua);
      res.json({ ok: true });
      return;
    }
    console.warn(`[telegram-auth] code rejected (${result.status}) from ${ip}`);
    onInvalidToken?.(ip, 'otp');
    if (result.status === 'invalid') {
      res.status(401).json({ error: `Wrong code. ${result.attemptsLeft} attempt(s) left.` });
      return;
    }
    if (result.status === 'locked') setOtpCookie(res, '', 0);
    res.status(401).json({ error: 'Code expired or used up. Request a new one.', expired: true });
  });

  // Login links (only sent by sendLoginLink, e.g. a bot /login command).
  // Step 1 — never consumes the token (see CONFIRM_HTML).
  router.get('/login/:token', (req: Request<{ token: string }>, res: Response) => {
    if (!AUTH_ENABLED) {
      res.status(503).json({ auth: 'not-configured', error: 'Auth not configured' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (!tokenStore.peek(req.params.token)) {
      res.status(401).send(EXPIRED_HTML);
      return;
    }
    res.send(CONFIRM_HTML);
  });

  // Step 2: consume the one-time token → set session cookie → redirect to app
  router.post('/login/:token', (req: Request<{ token: string }>, res: Response) => {
    const ip = rateLimiter.getIp(req);
    const ua = req.headers['user-agent'] ?? 'unknown';
    const token = req.params.token;

    if (!AUTH_ENABLED) {
      res.status(503).json({ auth: 'not-configured', error: 'Auth not configured' });
      return;
    }

    const consumed = tokenStore.consume(token);
    if (!consumed.valid) {
      console.warn(`[telegram-auth] invalid/expired token from ${ip}`);
      onInvalidToken?.(ip, token);
      res.status(401).send(EXPIRED_HTML);
      return;
    }

    session.set(res, consumed.chatId);
    console.log(`[telegram-auth] session created — chat ${consumed.chatId} | IP: ${ip} | UA: ${ua}`);
    onSessionCreated?.(ip, ua);
    // 303: the browser follows with a GET, never re-POSTs.
    res.redirect(303, '/');
  });

  function dispose(): void {
    clearInterval(tokenCleanupInterval);
  }

  return { router, requireSession, AUTH_ENABLED, warnings, sendLoginLink, getSessionChatId, dispose };
}

export function createTokenCleanupInterval(
  tokenStore: Pick<ReturnType<typeof createTokenStore>, 'cleanup'>,
): NodeJS.Timeout {
  const handle = setInterval(() => {
    tokenStore.cleanup();
  }, 60_000);
  handle.unref?.();
  return handle;
}

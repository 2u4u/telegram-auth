# shared-auth

Telegram-based passwordless auth for Express + nginx projects.

**Not a library. Not a service. An inline copy.**

Copy `src/` into your project and import directly. No package dependency, no cross-repo CI wiring, no lockfile pain. If you fix a bug, copy it to other projects manually.

---

## How it works

1. User visits a protected page → nginx `auth_request` hits `/api/auth/check`
2. No valid session cookie → nginx returns 302 to `/login.html`
3. User clicks "Send login code" → `POST /api/auth/request` → server starts a login attempt: a random attempt id goes into an HttpOnly `<cookieName>_otp` cookie on this browser, and each configured chat gets its own 6-digit code by Telegram (no link in the message):
   ```
   🔐 My App: код входа 123456

   Только для myapp.usmanov.me. Действует 5 минут, один раз. Никому не пересылайте.

   📍 IP: 1.2.3.4 (Berlin, Germany)
   🌐 Mozilla/5.0 …
   ```
4. User types the code on the login page → `POST /api/auth/verify` with JSON `{ "code": "123456" }` (spaces/dashes ignored) → code checked against this browser's attempt → HMAC-signed session cookie for the chat whose code matched, otp cookie cleared, `{ ok: true }`; the page then goes to `/`.
   Errors are `401 { error }` (`"Wrong code. N attempt(s) left."`), or `401 { error, expired: true }` when the attempt is gone (expired, used, locked, or no otp cookie) — the page should then offer a new code. `400` for a malformed code, `429` when rate-limited.
5. All subsequent requests pass the cookie; `/api/auth/check` returns 200

The session is created in the browser that asked for it, not in Telegram's in-app browser.

**Login links (bot-only).** `sendLoginLink(chatId)` still sends a one-time link `APP_URL/api/auth/login/<token>` (2h TTL) to one chat, e.g. for a bot `/login` command. `/request` never sends links. `GET /api/auth/login/<token>` shows a tiny page that auto-submits `POST /api/auth/login/<token>` → token consumed, session cookie set, 303 to `/`. The GET never consumes the token: Telegram (and other link-preview fetchers) request every delivered link before the user taps it.

No passwords. No email. Telegram is the identity provider.

---

## Features

- One-time 6-digit login codes via Telegram, typed into the browser that requested them:
  - one code per recipient chat (`crypto.randomInt`); the session carries the chatId whose code matched
  - only `SHA-256(attemptId:code)` kept in memory; constant-time compare
  - bound to the browser by the `<cookieName>_otp` cookie (HttpOnly, SameSite=Strict, Path=/api/auth, Secure when `appUrl` is https or `secureCookie` is set)
  - 5 min TTL, single use; the attempt burns after 5 wrong guesses
  - `POST /verify` rate-limited to 10 / 10 min per IP
- One-time login links for bots via `sendLoginLink` (2h TTL)
- HMAC-signed session cookies (no DB, no Redis)
- Per-IP rate limiting of `/request` (in-memory, 3 requests / 10 min by default)
- IP geolocation in Telegram message (via ip-api.com, optional)
- `AUTH_ENABLED` flag — enabled when at least one chat ID is configured
- Static bypass tokens via `Authorization: Bearer <token>` (for iOS Shortcuts / automation)

---

## Files

```
src/
  index.ts      — createTelegramAuth() factory, all routes
  otp.ts        — in-memory one-time code store (login attempts)
  types.ts      — TelegramAuthConfig + TelegramAuth interfaces
  session.ts    — HMAC cookie sign/validate/set
  tokens.ts     — in-memory one-time login-link token store (sendLoginLink)
  rateLimit.ts  — per-IP rate limiter
  geo.ts        — IP geolocation via ip-api.com
  telegram.ts   — managed login-message endpoint, message format + broadcast
  cookies.ts    — cookie header parser
```

---

## Location convention

Auth code must always live at **`src/auth/`** inside the project's API source, and always imported as `'./auth/index.js'`. This is not optional — the consistent path is what makes library syncing trivial.

```
<project>/
  <project>-api/
    src/
      auth/          ← always here, always this name
        index.ts
        types.ts
        session.ts
        tokens.ts
        otp.ts
        rateLimit.ts
        geo.ts
        telegram.ts
        cookies.ts
      auth.ts        ← thin wrapper: createTelegramAuth({ ... })
      index.ts
```

## Syncing

**Library → project** (update a project to latest auth):
```bash
cp -r ~/projects/telegram-auth/src/* <project-api>/src/auth/
```

**Project → library** (you fixed a bug in a project, save it back):
```bash
cp -r <project-api>/src/auth/* ~/projects/telegram-auth/src/
```

The paths are always the same. No find-and-replace, no manual diffing.

---

## Adding to a project

**1. Copy the source**

```bash
cp -r ~/projects/telegram-auth/src/ <project-api>/src/auth/
```

**2. Import in your Express app**

```typescript
// src/auth.ts
import { createTelegramAuth } from './auth/index.js';

const auth = createTelegramAuth({
  cookieName: 'myapp_session',           // unique per app
  botToken: process.env.TELEGRAM_BOT_TOKEN,
  chatIds: [process.env.TELEGRAM_CHAT_ID ?? ''].filter(Boolean),
  appUrl: process.env.APP_URL ?? 'http://localhost:3000',
  sessionSecret: process.env.SESSION_SECRET,
  appName: 'My App',
  sessionMaxAge: 24 * 60 * 60_000,
});

export const { router: authRouter, requireSession, AUTH_ENABLED, dispose } = auth;
```

**3. Mount in Express**

```typescript
// src/index.ts
app.use('/api/auth', authRouter);
```

**4. Add env vars** (in the app's `.env` on the server)

```
# Login codes are sent via ntfc (mssge.ru → @ntfc_bot). Full keyed URL, https only.
# Without it /request answers 502 (fails closed). TELEGRAM_BOT_TOKEN is ignored.
NTFC_URL=https://mssge.ru/api/send-message/<NTFC_KEY>
TELEGRAM_CHAT_ID=<your chat id>
SESSION_SECRET=<random string>
APP_URL=https://myapp.usmanov.me
```

**5. Add `login.html`** to the web app's `public/` directory
Copy from `kalem/public/login.html` (button → code input → `POST /api/auth/verify`) and update the title/branding. The page needs: a "Send login code" button that `POST`s `/api/auth/request`, then a code input (`inputmode="numeric" autocomplete="one-time-code"`) that `POST`s `{ code }` as JSON to `/api/auth/verify` and goes to `/` on 200. The router parses the `/verify` JSON body itself.

The router must be mounted at `/api/auth` (the otp cookie path and login links assume it). `/api/auth/*` must not be behind `auth_request`, so `/request` and `/verify` work without a session.

**6. Configure nginx** — copy the auth_request pattern from `muhasib/nginx.conf`:

```nginx
location = /login.html { add_header Cache-Control "no-cache"; }
location @login { return 302 /login.html; }
location / {
    auth_request /api/auth/check;
    error_page 401 = @login;
    try_files $uri $uri/ /index.html;
}
```

**7. No changes to Dockerfile or CI** — the auth files are just TypeScript source in your project.

---

## Routes mounted by authRouter

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/check` | 200 if valid session, 401 if not — used by nginx `auth_request` |
| `GET` | `/status` | `{ authenticated, authEnabled }` — for frontend polling |
| `POST` | `/request` | Start a login attempt: set the `<cookieName>_otp` cookie, send each chat its code. Rate-limited per IP (3 / 10 min). |
| `POST` | `/verify` | JSON `{ code }` → check against this browser's attempt, set session cookie. Rate-limited per IP (10 / 10 min). |
| `GET` | `/login/:token` | Login link from `sendLoginLink`: confirm page, never consumes the token |
| `POST` | `/login/:token` | Consume token, set session cookie, 303 to `/` |

---

## Config options

| Option | Required | Default | Notes |
|--------|----------|---------|-------|
| `cookieName` | ✅ | — | Unique per app, e.g. `muhasib_session` |
| `botToken` | — | — | Deprecated and ignored; login messages use the managed sender |
| `chatIds` | ✅ | — | Array of chat IDs to send login codes to (one code each) |
| `appUrl` | ✅ | — | Public URL: host shown in the message, `sendLoginLink` URLs, https → Secure otp cookie |
| `sessionSecret` | — | auto-generated | Set in env or sessions reset on restart |
| `appName` | — | `'App'` | Shown in the Telegram message |
| `sessionMaxAge` | — | 24h | Session cookie lifetime in ms |
| `tokenMaxAge` | — | 2h | `sendLoginLink` token lifetime in ms (codes always last 5 min) |
| `rateLimit` | — | 3/10min | Per-IP rate limit for `/request` |
| `geoLookup` | — | `true` | Include IP location in Telegram message |
| `staticTokens` | — | `[]` | Bypass tokens accepted as `Authorization: Bearer <token>` |

---

## Current usage

| Project | Cookie | Notes |
|---------|--------|-------|
| muhasib | `muhasib_session` | Reference implementation — copy from here |
| sms-parser | `sms_session` | Pending migration to inline copy |
| kalem | `kalem_session` | Pending migration to inline copy |

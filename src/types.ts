export interface TelegramAuthConfig {
  /** Cookie name, unique per app (e.g. 'sms_session', 'kalem_session') */
  cookieName: string;
  /** Deprecated: ignored. Login messages are sent through the managed message endpoint. */
  botToken?: string;
  /** Chat IDs to send login codes to. Supports multiple (broadcast); each chat gets its own code. */
  chatIds: string[];
  /** Public app URL: its host is named in the login message, it builds sendLoginLink URLs, and https adds Secure to the OTP cookie */
  appUrl: string;
  /** HMAC secret for signing session cookies. Auto-generated if omitted (resets on restart). */
  sessionSecret?: string;
  /** App name shown in the Telegram login message */
  appName?: string;
  /** Session cookie max age in ms. Default: 24 hours */
  sessionMaxAge?: number;
  /** Whether to add the Secure attribute to the session cookie. Default: false */
  secureCookie?: boolean;
  /** Development-only bypass for local auth debugging. Never enable in production. */
  devBypass?: boolean;
  /** Login-link token (sendLoginLink) max age in ms. Default: 2 hours. Login codes always last 5 minutes. */
  tokenMaxAge?: number;
  /** Rate limit for login requests. Default: 3 per 10 minutes per IP */
  rateLimit?: { max: number; windowMs: number };
  /** Whether to look up IP geolocation and include it in the Telegram message. Default: true */
  geoLookup?: boolean;
  /** Static bypass tokens accepted as Authorization: Bearer tokens (for automated clients like iOS Shortcuts) */
  staticTokens?: string[];
  /** Called after a login code was sent */
  onLoginRequest?: (ip: string, ua: string, geo: string) => void;
  /** Called when a code or login link created a session */
  onSessionCreated?: (ip: string, ua: string) => void;
  /** Called on a rejected login link token, or a rejected code (token is then 'otp') */
  onInvalidToken?: (ip: string, token: string) => void;
}

export interface TelegramAuth {
  /** Express router mounting POST /request, POST /verify, GET + POST /login/:token, GET /check, GET /status */
  router: import('express').Router;
  /** Express middleware requiring a valid session. */
  requireSession: import('express').RequestHandler;
  /** Whether auth is enabled (chatIds configured) */
  AUTH_ENABLED: boolean;
  /** Runtime auth warnings that consumers may surface in health checks. */
  warnings: string[];
  /**
   * Generate a one-time login link and send it to a specific chat.
   * Useful for bot /login commands.
   */
  sendLoginLink: (chatId: string) => Promise<string>;
  /**
   * Returns the chatId from the session cookie, or null when no valid session.
   * Static-token Authorization: Bearer requests are intentionally treated as anonymous and
   * return null — callers needing a chatId for those should resolve it
   * separately (e.g. via a token→chatId mapping env var).
   */
  getSessionChatId: (req: import('express').Request) => string | null;
  /** Clear background auth timers before shutting down or disposing test instances. */
  dispose: () => void;
}

/**
 * A site's own login dialog: the browser's 401 prompt for HTTP Basic or Digest (ADR 0033).
 *
 * It is a browser window, not a page, so no content script sees it and no ref points at it. The
 * extension holds the request at `webRequest.onAuthRequired` instead, and this file is the part of
 * that which is the same in every browser and needs no browser: what a challenge is, what an answer
 * may contain, and what the agent is told. The password exists in `AuthAnswer` for exactly as long
 * as it takes to hand it to the browser and appears in no other type here, so nothing in this file can
 * print it.
 */

/** How long the browser's own dialog is held back while an agent might answer, before it takes over. */
export const AUTH_HOLD_MS = 25_000;

/** Longer than this is not a user name or a password a person typed; refused before any window. */
export const MAX_AUTH_FIELD = 256;

/** What the extension keeps of one challenge. Never a credential, never a path or a query. */
export interface AuthChallenge {
  /** `https://host:port`, the origin the credentials would go to. */
  origin: string;
  /** The host (and port) as the browser's dialog names it. */
  host: string;
  /** The server's own words for the area it protects. Untrusted text, shown as text. */
  realm: string;
  /** `basic`, `digest`, or whatever the server named. */
  scheme: string;
  /** A proxy asks, not the site. The origin is then the proxy's. */
  isProxy: boolean;
  /** When it arrived, ms since the epoch. */
  at: number;
}

/** What `webRequest.onAuthRequired` reports of a challenge, narrowed to what is read here. */
export interface AuthFacts {
  url?: unknown;
  realm?: unknown;
  scheme?: unknown;
  isProxy?: unknown;
  challenger?: { host?: unknown; port?: unknown } | null;
}

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');

/** The challenge a browser event describes, or null for one that cannot be answered here. */
export function challengeOf(facts: AuthFacts, at: number): AuthChallenge | null {
  let origin: string;
  try {
    const url = new URL(String(facts.url ?? ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    origin = url.origin;
  } catch {
    return null;
  }
  const host = text(facts.challenger?.host, 253);
  const port = facts.challenger?.port;
  if (!host) return null;
  return {
    origin,
    host: typeof port === 'number' && port > 0 ? `${host}:${port}` : host,
    realm: text(facts.realm, 200),
    scheme: text(facts.scheme, 20).toLowerCase() || 'basic',
    isProxy: facts.isProxy === true,
    at,
  };
}

export type AuthAnswer = { action: 'cancel' } | { action: 'login'; username: string; password: string };

const KEYS = new Set(['tabId', 'browser', 'action', 'username', 'password']);

/** Validate what the agent sent. Fail closed; the error never repeats a value it was given. */
export function parseAuthRespond(raw: unknown): AuthAnswer | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'params must be an object';
  const src = raw as Record<string, unknown>;
  for (const key of Object.keys(src)) if (!KEYS.has(key)) return `unknown key "${key}"`;
  if (src.action === 'cancel') {
    if (src.username !== undefined || src.password !== undefined)
      return 'cancel takes no username or password';
    return { action: 'cancel' };
  }
  if (src.action !== 'login') return 'action must be "login" or "cancel"';
  const { username, password } = src;
  if (typeof username !== 'string' || username === '') return 'username must be a non-empty string';
  if (typeof password !== 'string' || password === '') return 'password must be a non-empty string';
  if (username.length > MAX_AUTH_FIELD || password.length > MAX_AUTH_FIELD)
    return `username and password must each be at most ${MAX_AUTH_FIELD} characters`;
  if (/[\r\n\0]/.test(username) || username.includes(':'))
    return 'username must not contain a colon or a line break';
  return { action: 'login', username, password };
}

/** The challenge as the agent reads it: who asks, what for, how long ago. No credential ever. */
export function describeChallenge(
  c: AuthChallenge,
  now: number,
): {
  host: string;
  realm: string;
  scheme: string;
  isProxy: boolean;
  ageMs: number;
} {
  return {
    host: c.host,
    realm: c.realm,
    scheme: c.scheme,
    isProxy: c.isProxy,
    ageMs: Math.max(0, now - c.at),
  };
}

/** The sentence a method answers with while a challenge is open on its tab. */
export function authRequiredMessage(c: AuthChallenge): string {
  return (
    `the tab is waiting for a login at ${c.host}${c.realm ? ` (realm "${c.realm}")` : ''} — the browser's ` +
    `own ${c.scheme} sign-in dialog, which is not part of any page. Use page_auth_status to read it and ` +
    "page_auth_respond to cancel it. Logging in is the person's decision: ask them for the account, " +
    'never guess one.'
  );
}

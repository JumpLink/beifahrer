/**
 * The bridge: a WebSocket server on 127.0.0.1 that browsers running the beifahrer extension
 * connect to, and a `call()` that sends one request to one of them.
 *
 * Each agent session runs its own bridge on its own port of the range (ADR 0007, `listenInRange`),
 * and the extension keeps one socket per bridge. A bridge talks to browsers only: no other bridge
 * ever connects to it, so its protocol version and method set are its own and a session started
 * from an older bundle cannot hold back a newer one.
 *
 * Admission, in this order, before a connection may receive or send a single request:
 *   1. the peer address is loopback, and the handshake carries an extension Origin. Anything
 *      else, above all a web page (which always sends its Origin), is refused IN the handshake,
 *      before a socket exists;
 *   2. the first frame is a `hello` with a matching token (constant-time), within five seconds;
 *   3. the hello does not name THIS bridge as the one the person disconnected (`dismissed`).
 *
 * The bridge holds no policy. Everything the agent may or may not do is decided in the browser;
 * this side only routes. That is deliberate: this is the process the agent talks to.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ASK_TIMEOUT_MS,
  CLOSE,
  ChunkAssembler,
  MAX_WAIT_MS,
  REQUIRED_LEVEL,
  PROTOCOL_VERSION,
  bindFirstFree,
  cleanSessionLabel,
  isExtensionOrigin,
  isLoopbackAddress,
  outdatedExtensionNote,
  parseChunk,
  parseHello,
  parseResponse,
  parseState,
  type ReportedState,
  tokensEqual,
  type AgentSession,
  type BridgeStatus,
  type BrowserGone,
  type ConnectedBrowser,
  type DesktopInfo,
  type Hello,
  type McpClient,
  type Method,
  type Params,
  type PortRange,
  type Result,
  type SiblingBrowser,
  type Welcome,
  type WireError,
} from '@beifahrer/core';

import { followDesktop, type AccentSource } from './desktop.ts';
import { PendingCalls } from './pending.ts';

export interface BrowserConnection {
  id: string;
  hello: Hello;
  connectedAt: Date;
}

export class BridgeError extends Error {
  constructor(readonly wire: WireError) {
    super(wire.message);
  }
}

/** What an MCP server needs from the browsers. */
export interface BrowserAccess {
  call<M extends Method>(method: M, params: Params<M>, browser?: string): Promise<Result<M>>;
  status(): BridgeStatus;
}

interface Live extends BrowserConnection {
  socket: WebSocket;
  pending: PendingCalls;
  chunks: ChunkAssembler;
  /** What the extension said about itself (ADR 0030). Never part of `BridgeStatus`. */
  state: ReportedState;
}

export interface BridgeOptions {
  port: number;
  token: string;
  version: string;
  /** How the person sees this session in the popup. `setLabel` changes it later. */
  label?: string;
  /** Default per-call timeout. Writes wait for a person, so they get their own, longer one. */
  timeoutMs?: number;
  helloTimeoutMs?: number;
  /**
   * How long a call waits for the FIRST browser of a session. The extension finds a new bridge
   * within a few probe rounds, which back off up to 5 s each, so a session's first call should not
   * fail for being early. Never applied after a browser left: that is a decision or a loss, not
   * lateness.
   */
  browserWaitMs?: number;
  /**
   * Where the desktop's accent colour comes from (desktop.ts: `desktopSource()`). Omitted or null:
   * the welcome carries none, which is what the unit tests want.
   */
  desktop?: AccentSource | null;
}

/*
 * A bridge has to stay reachable while it listens: once nothing in JS references it, GJS collects
 * it and the port silently stops listening after ~10 s (measured). `@gjsify/ws` 0.53.0 keeps its own
 * WebSocketServer in a module-level Set (gjsify#1809 — `_activeWebSocketServers`, the same guard
 * `@gjsify/http` and `@gjsify/net` use), so nothing is needed here and the bridge holds no such Set
 * of its own. Before that bump it had one, and it was load-bearing, not decoration.
 *
 * The import below says `ws` but the guard has to come from `@gjsify/ws`: the GJS build rewrites
 * that specifier (resolve-npm's ALIASES_NODE_FOR_GJS, `ws: '@gjsify/ws'`), which is why
 * `@gjsify/ws` is a listed dependency and stays one. On Node the same import is the upstream `ws`
 * package, which never needed a guard.
 */

/** Writes can wait for the confirmation window, which gives the person two minutes. */
export const WRITE_TIMEOUT_MS = ASK_TIMEOUT_MS + 15_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const BROWSER_WAIT_MS = 15_000;
const WRITES: ReadonlySet<Method> = new Set([
  'page.fill',
  'page.enterCode',
  'page.authRespond',
  'page.click',
  'page.upload',
  'tabs.close',
]);

/** `page.wait` waits up to MAX_WAIT_MS in the browser; the call must outlive that. */
export const WAIT_TIMEOUT_MS = MAX_WAIT_MS + 15_000;

/**
 * A method that touches a site may first wait for the person's answer to an access prompt
 * (ADR 0010), so it gets that window's time on top of its own.
 */
export function timeoutFor(method: Method, readTimeoutMs = DEFAULT_TIMEOUT_MS): number {
  const own =
    method === 'page.wait'
      ? Math.max(WAIT_TIMEOUT_MS, readTimeoutMs)
      : WRITES.has(method)
        ? WRITE_TIMEOUT_MS
        : readTimeoutMs;
  return REQUIRED_LEVEL[method] === null ? own : own + ASK_TIMEOUT_MS;
}

export class Bridge extends EventEmitter implements BrowserAccess {
  #server: WebSocketServer | null = null;
  #live = new Map<string, Live>();
  #session: AgentSession;
  #desktop: DesktopInfo = {};
  #unfollowDesktop: () => void = () => undefined;
  /**
   * The browser that was connected and is not any more, and why. Kept so the calls and the
   * `browsers_list` that come AFTER the close still say it: the socket is gone, and with it the
   * evidence (issue #28). Cleared as soon as a browser is connected again.
   */
  #disconnected: BrowserGone | null = null;
  /** The browser's own name for `#disconnected`, for the diagram's dashed card (ADR 0025 § 8a). */
  #goneName: string | null = null;
  /** The MCP client of this bridge's stdio; null until it has introduced itself (ADR 0025 § 8). */
  #client: McpClient | null = null;

  constructor(readonly options: BridgeOptions) {
    super();
    this.#session = {
      label: cleanSessionLabel(options.label) ?? 'beifahrer',
      pid: process.pid,
      instance: randomUUID(),
      startedAt: new Date().toISOString(),
    };
  }

  /** Resolves once listening; rejects with the listen error (the port is taken, most likely). */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({
        host: '127.0.0.1',
        port: this.options.port,
        // Refused IN the handshake, before a socket exists: a web page that opens
        // ws://127.0.0.1 gets an HTTP 401/403 and never reaches the hello step, and neither does
        // a local process without an extension Origin.
        verifyClient: (info: { origin: string; req: { socket?: { remoteAddress?: string } } }) =>
          isLoopbackAddress(info.req?.socket?.remoteAddress) && isExtensionOrigin(info.origin),
      });
      const onError = (err: Error) => {
        server.close();
        reject(err);
      };
      server.once('error', onError);
      server.once('listening', () => {
        server.off('error', onError);
        server.on('error', (err) => this.emit('error', err));
        this.#unfollowDesktop = followDesktop(this.options.desktop ?? null, (d) => this.setDesktop(d));
        resolve();
      });
      server.on('connection', (socket) => this.#admit(socket));
      this.#server = server;
    });
  }

  async stop(): Promise<void> {
    for (const conn of this.#live.values()) conn.socket.close(CLOSE.shutdown, 'bridge stopping');
    const server = this.#server;
    this.#server = null;
    this.#unfollowDesktop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get port(): number {
    const addr = this.#server?.address();
    return typeof addr === 'object' && addr ? addr.port : this.options.port;
  }

  get session(): AgentSession {
    return this.#session;
  }

  /**
   * Rename the session, e.g. once the MCP client has said who it is. Connected browsers hear it
   * at once; a label that cleans to nothing is ignored.
   */
  setLabel(label: string): void {
    const clean = cleanSessionLabel(label);
    if (!clean || clean === this.#session.label) return;
    this.#session = { ...this.#session, label: clean };
    for (const conn of this.#live.values()) {
      if (conn.socket.readyState === conn.socket.OPEN)
        conn.socket.send(JSON.stringify({ type: 'session', label: clean }));
    }
    this.emit('session');
  }

  /**
   * The MCP client introduced itself (or went away: null). Connected browsers hear it at once, so
   * the popup can tell "bound, nobody there" from "an AI app is attached" (ADR 0025 § 8).
   */
  setClient(client: McpClient | null): void {
    const name = client ? cleanSessionLabel(client.name) : null;
    const version = client ? cleanSessionLabel(client.version) : null;
    const next: McpClient | null = name ? { name, ...(version ? { version } : {}) } : null;
    if (JSON.stringify(next) === JSON.stringify(this.#client)) return;
    this.#client = next;
    this.#broadcastSession();
  }

  get client(): McpClient | null {
    return this.#client;
  }

  #broadcastSession(): void {
    for (const conn of this.#live.values()) {
      if (conn.socket.readyState === conn.socket.OPEN)
        conn.socket.send(
          JSON.stringify({ type: 'session', label: this.#session.label, client: this.#client }),
        );
    }
  }

  /** The browsers other than `except`, by name only — what a popup draws as stacked cards. */
  siblingsOf(except: string): SiblingBrowser[] {
    const out: SiblingBrowser[] = [];
    for (const conn of this.#live.values()) {
      if (conn.id === except) continue;
      const name = cleanSessionLabel(conn.hello.browser.name);
      if (name) out.push({ name, connected: true });
    }
    const gone = this.#goneName ? cleanSessionLabel(this.#goneName) : null;
    if (gone) out.push({ name: gone, connected: false });
    return out;
  }

  #broadcastBrowsers(): void {
    for (const conn of this.#live.values()) {
      if (conn.socket.readyState === conn.socket.OPEN)
        conn.socket.send(JSON.stringify({ type: 'browsers', browsers: this.siblingsOf(conn.id) }));
    }
  }

  /** The desktop's accent changed (or was read first): connected browsers hear it at once. */
  setDesktop(desktop: DesktopInfo): void {
    if (desktop.accent === this.#desktop.accent) return;
    this.#desktop = desktop;
    for (const conn of this.#live.values()) {
      if (conn.socket.readyState === conn.socket.OPEN)
        conn.socket.send(JSON.stringify({ type: 'desktop', desktop }));
    }
  }

  connections(): BrowserConnection[] {
    return [...this.#live.values()].map(({ id, hello, connectedAt }) => ({ id, hello, connectedAt }));
  }

  /**
   * What each connected browser reported about its pause, by connection id (ADR 0030). Only the
   * registry publisher reads this; it is deliberately not in `status()`, which agents see.
   */
  reported(): Map<string, ReportedState> {
    return new Map([...this.#live.values()].map((c) => [c.id, { ...c.state }]));
  }

  status(): BridgeStatus {
    return {
      port: this.port,
      version: this.options.version,
      session: this.#session,
      browsers: this.connections().map(toConnectedBrowser),
      // Present only while nobody is connected, so `browsers_list` names the cause rather than
      // leaving "empty" to be read (issue #28).
      ...(this.#disconnected ? { disconnected: this.#disconnected } : {}),
    };
  }

  /** Wait until at least one browser is connected, or time out. */
  waitForConnection(timeoutMs: number): Promise<BrowserConnection> {
    const first = this.connections()[0];
    if (first) return Promise.resolve(first);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('connected', onConnected);
        reject(new Error(`no browser connected within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      const onConnected = (conn: BrowserConnection) => {
        clearTimeout(timer);
        resolve(conn);
      };
      this.once('connected', onConnected);
    });
  }

  /** Pick the connection a call goes to — see `resolveBrowser`. */
  resolve(browser?: string): BrowserConnection {
    return resolveBrowser(this.connections(), browser, this.#disconnected ?? undefined);
  }

  async call<M extends Method>(method: M, params: Params<M>, browser?: string): Promise<Result<M>> {
    if (this.#live.size === 0 && !this.#disconnected) {
      // A session that just started may be a probe round ahead of the extension. Not after a
      // browser left: a person's disconnect must never be retried (`goneSentence`).
      await this.waitForConnection(this.options.browserWaitMs ?? BROWSER_WAIT_MS).catch(() => undefined);
    }
    const target = this.resolve(browser);
    const conn = this.#live.get(target.id)!;
    if (!conn.hello.capabilities.includes(method)) {
      // The extension's own reason, not a sentence invented here: "not allowed" and "cannot" call
      // for different next moves, and one of them is the person (issue #31).
      const why = conn.hello.unsupported?.[method];
      throw new BridgeError({
        code: 'unsupported',
        message: `${label(conn)} cannot do ${method}${why ? `: ${why}` : ''}`,
      });
    }
    const timeoutMs = timeoutFor(method, this.options.timeoutMs);
    const { id, promise } = conn.pending.open<Result<M>>(
      timeoutMs,
      () =>
        new BridgeError({ code: 'timeout', message: `${method} got no answer within ${timeoutMs / 1000} s` }),
    );
    conn.socket.send(JSON.stringify({ type: 'request', id, method, params }));
    // A stale extension fails on a page in ways that read like a page problem (issue #210).
    return promise.catch((err: unknown) => {
      const note = outdatedExtensionNote(conn.hello.extension.version, this.options.version);
      if (note && err instanceof BridgeError && err.wire.code === 'failed') {
        throw new BridgeError({ ...err.wire, message: `${err.wire.message}. ${note}` });
      }
      throw err;
    });
  }

  #admit(socket: WebSocket): void {
    const helloTimer = setTimeout(
      () => socket.close(CLOSE.unauthorized, 'no hello'),
      this.options.helloTimeoutMs ?? 5_000,
    );
    socket.once('message', (data) => {
      clearTimeout(helloTimer);
      let raw: unknown;
      try {
        raw = JSON.parse(String(data));
      } catch {
        socket.close(CLOSE.protocol, 'not JSON');
        return;
      }
      const hello = parseHello(raw);
      if (typeof hello === 'string') {
        const proto = (raw as { protocol?: unknown } | null)?.protocol;
        socket.close(proto !== PROTOCOL_VERSION ? CLOSE.protocol : CLOSE.unauthorized, hello);
        return;
      }
      if (!tokensEqual(hello.token, this.options.token)) {
        socket.close(CLOSE.unauthorized, 'wrong token');
        return;
      }
      // After the token: only a paired extension may learn that it had dismissed this bridge.
      if (hello.dismissed === this.#session.instance) {
        socket.close(CLOSE.dismissed, 'the person disconnected this session');
        return;
      }
      this.#admitBrowser(socket, hello);
    });
    socket.on('error', () => socket.terminate());
  }

  #admitBrowser(socket: WebSocket, hello: Hello): void {
    const conn: Live = {
      id: randomUUID().slice(0, 8),
      hello,
      connectedAt: new Date(),
      socket,
      pending: new PendingCalls(),
      chunks: new ChunkAssembler(),
      state: {},
    };
    this.#live.set(conn.id, conn);
    // A browser is here, so whatever ended the last one no longer describes this session.
    this.#disconnected = null;
    this.#goneName = null;
    const welcome: Welcome = {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      bridge: { version: this.options.version },
      connectionId: conn.id,
      session: this.#session,
      ...(this.#desktop.accent ? { desktop: this.#desktop } : {}),
      client: this.#client,
      browsers: this.siblingsOf(conn.id),
    };
    socket.send(JSON.stringify(welcome));
    this.#broadcastBrowsers();
    socket.on('message', (frame) => this.#onFrame(conn, frame));
    socket.on('close', (code) => this.#drop(conn, code));
    this.emit('connected', { id: conn.id, hello, connectedAt: conn.connectedAt });
  }

  #onFrame(conn: Live, data: unknown): void {
    let raw: unknown;
    try {
      raw = JSON.parse(String(data));
    } catch {
      return;
    }
    if ((raw as { type?: string } | null)?.type === 'ping') {
      conn.socket.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    const state = parseState(raw);
    if (state) {
      // Replaces the whole pair: a field that is not a boolean is unknown, not the old value.
      conn.state = state;
      this.emit('state', conn.id);
      return;
    }
    const chunk = parseChunk(raw);
    if (chunk) {
      const whole = conn.chunks.add(chunk);
      if (whole === null) return;
      try {
        raw = JSON.parse(whole);
      } catch {
        return;
      }
    }
    const res = parseResponse(raw);
    if (!res) return;
    if (res.ok) conn.pending.resolve(res.id, res.result);
    else conn.pending.reject(res.id, new BridgeError(res.error));
  }

  #drop(conn: Live, code: number): void {
    this.#live.delete(conn.id);
    conn.chunks.clear();
    // The person's no outlives another browser that merely went away after it.
    const refused = this.#disconnected?.by === 'person' && code !== CLOSE.personDisconnected;
    if (!refused) {
      this.#disconnected = {
        by: code === CLOSE.personDisconnected ? 'person' : 'lost',
        browser: label(conn),
        at: new Date().toISOString(),
      };
      this.#goneName = conn.hello.browser.name;
    }
    this.#broadcastBrowsers();
    conn.pending.rejectAll(() => new BridgeError({ code: 'failed', message: goneMessage(conn, code) }));
    this.emit('disconnected', conn.id);
  }
}

/**
 * Start a bridge on the first free port of the range. Every agent session calls this; the
 * extension probes the whole range and connects to each bridge it finds.
 */
export async function listenInRange(range: PortRange, options: Omit<BridgeOptions, 'port'>): Promise<Bridge> {
  const { value } = await bindFirstFree(range, async (port) => {
    const bridge = new Bridge({ ...options, port });
    await bridge.start();
    return bridge;
  });
  return value;
}

/**
 * The one sentence that says WHICH close this was, shared by the message a pending call fails with
 * and by the ones that follow it — the same cause must not read two ways (issue #28).
 *
 * Two very different things close a socket mid-call: the person disconnected THIS session in the
 * browser, which is their decision (ADR 0005, so ask them and do not work around it), or the
 * browser went away / the connection dropped, which may be transient (so look again).
 *
 * The extension sends `CLOSE.personDisconnected` for a dismissal (its popup's Disconnect), and the
 * code reaches this side on both runtimes (measured on GJS). Anything else — 1000, 1005 from a
 * socket that died without a close frame, 1006 — is a connection that went away.
 */
function goneHead(who: string, by: BrowserGone['by']): string {
  return by === 'person'
    ? `${who} disconnected because the person disconnected this session in the browser — their decision`
    : `${who} went away — the browser closed or the connection dropped, which may be temporary`;
}

/** For a call that was already in flight when the socket closed. */
export function goneMessage(conn: BrowserConnection, code: number): string {
  const by = code === CLOSE.personDisconnected ? 'person' : 'lost';
  return by === 'person'
    ? `${goneHead(label(conn), by)}: do not reconnect or retry, ask them to reconnect it.`
    : `${goneHead(label(conn), by)}: check browsers_list, it may come back.`;
}

/** The same distinction for a call that finds nobody connected after a close the bridge saw. */
function goneSentence(gone: BrowserGone): string {
  return gone.by === 'person'
    ? `${goneHead(gone.browser, gone.by)}: do not reconnect or retry, ask them to reconnect it. `
    : `${goneHead(gone.browser, gone.by)}: check browsers_list, it may come back. `;
}

/**
 * Pick the connection a call goes to. With one browser connected, that one. With several, the
 * caller must say which — guessing would send a write to the wrong browser.
 *
 * `gone` is what the bridge knows about the browser that was connected and is not any more; it
 * names the cause in the empty case instead of listing the three possibilities every time.
 */
export function resolveBrowser<C extends BrowserConnection>(
  all: C[],
  browser?: string,
  gone?: BrowserGone,
): C {
  if (all.length === 0) {
    throw new BridgeError({
      code: 'failed',
      message:
        'no browser is connected to this Beifahrer session. ' +
        (gone ? goneSentence(gone) : '') +
        'The person needs the extension installed and ' +
        'paired (`beifahrer token`), the browser open, and this session not disconnected in the popup. ' +
        'A session that just started is found within a few seconds.' +
        (gone?.by === 'person' ? '' : ' If the browser is not running, browser_start opens it.'),
    });
  }
  if (!browser) {
    if (all.length === 1) return all[0]!;
    throw new BridgeError({
      code: 'invalid',
      message: `${all.length} browsers are connected — pass "browser" (one of: ${all.map(label).join(', ')}).`,
    });
  }
  const needle = browser.toLowerCase();
  const match = all.filter(
    (c) =>
      c.id === browser || c.hello.browser.family === needle || c.hello.browser.name.toLowerCase() === needle,
  );
  if (match.length === 1) return match[0]!;
  throw new BridgeError({
    code: match.length ? 'invalid' : 'not_found',
    message: match.length
      ? `"${browser}" matches ${match.length} connections — use the connection id: ${match.map(label).join(', ')}`
      : `no connected browser matches "${browser}" — connected: ${all.map(label).join(', ') || 'none'}`,
  });
}

export function toConnectedBrowser(c: BrowserConnection): ConnectedBrowser {
  return {
    id: c.id,
    browser: c.hello.browser,
    extension: c.hello.extension,
    capabilities: c.hello.capabilities,
    ...(c.hello.unsupported ? { unsupported: c.hello.unsupported } : {}),
    connectedAt: c.connectedAt.toISOString(),
  };
}

export function label(c: BrowserConnection): string {
  return browserLabel(toConnectedBrowser(c));
}

export function browserLabel(b: Pick<ConnectedBrowser, 'id' | 'browser'>): string {
  return `${b.browser.name} ${b.browser.version} (${b.id})`;
}

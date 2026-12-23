/**
 * The wire protocol between the bridge (MCP server, listens on 127.0.0.1) and the extension
 * (connects out). JSON text frames over one WebSocket.
 *
 *   extension → bridge   hello          first frame, carries the pairing token
 *   bridge → extension   welcome        or a close with one of the CLOSE codes below
 *   bridge → extension   request        { id, method, params }
 *   extension → bridge   response       { id, ok, result | error }
 *   extension → bridge   chunk          one piece of a response too big for one frame (chunks.ts)
 *   extension → bridge   ping           keep-alive; a Chromium MV3 service worker sleeps without it
 *   bridge → extension   pong
 *   bridge → extension   session        { label } — the session's name changed (the MCP client
 *                                        introduced itself after the extension connected)
 *   bridge → extension   desktop        { desktop } — the desktop's accent colour changed (desktop.ts)
 *   bridge → extension   browsers       { browsers } — the other browsers on this bridge changed
 *                                        (ADR 0025 § 8a)
 *
 * Only methods named in `REQUIRED_LEVEL` (policy.ts) exist. There is deliberately no "evaluate
 * this JavaScript" method: it would make the per-origin levels meaningless.
 *
 * Every agent session runs its own bridge on its own port from a small range (ports.ts), and the
 * extension keeps one socket per bridge (ADR 0007). A bridge never talks to another bridge.
 */

import type { AccessCheck } from './access-check.ts';
import { parseDesktop, type DesktopInfo } from './desktop.ts';
import type { DownloadOutcome } from './download-state.ts';
import type { ExpectState } from './expect.ts';
import type { ScriptWorld } from './evaluate.ts';
import type { Navigation } from './navigate.ts';
import type { Settled } from './settle.ts';
import type { Verdict } from './verdict.ts';

/** What a call that waited for the page to be quiet adds to its answer (settle.ts). */
type Quiet = Settled;

/** What a write adds: the page was settled, and the change it made (verdict.ts). */
type Acted = Settled & Verdict;
import type { UploadFile, UploadedFile } from './upload.ts';
import type { NetworkRow } from './network.ts';
import type { SourceAction, SourceHit, SourceRow } from './sources.ts';
import type { Feature } from './features.ts';
import type { ElementQuery, MetaQuery } from './find.ts';
import type { Level, Method } from './policy.ts';
import type { ChunkFrame } from './chunks.ts';
import type { ClosedSummary, GroupColor, SessionSummary } from './sessions.ts';

export const PROTOCOL_VERSION = 1;

export const CLOSE = {
  /**
   * The person disconnected this bridge instance in the popup (`Hello.dismissed`). The bridge
   * refuses before it registers the connection, so no call of that session can reach the browser.
   */
  dismissed: 4403,
  /**
   * The person disconnected THIS session while calls were in flight: the extension closing its own
   * socket (popup "Disconnect", `disconnectSession`) — the mirror of `dismissed`, in the other
   * direction. Without a code of its own that close went out as 1000 and read on the agent's side
   * exactly like a browser that went away, and the two call for opposite next moves (issue #28).
   *
   * Measured on GJS, 2026-09-30: a peer's application code AND its reason do reach the bridge's
   * `close` handler (@gjsify/ws reads Soup's `get_close_code`/`get_close_data`), so the bridge can
   * tell a dismissal from a dropped socket. A socket that dies without a close frame arrives as
   * 1005 with an empty reason, seconds later — also not this code.
   */
  personDisconnected: 4404,
  /** Token missing or wrong. The extension shows "not paired" and stops retrying. */
  unauthorized: 4401,
  /** Protocol version mismatch. The extension shows which side is too old. */
  protocol: 4400,
  /** The bridge is shutting down. The extension retries later. */
  shutdown: 4000,
} as const;

export type BrowserFamily = 'firefox' | 'chromium' | 'epiphany' | 'safari' | 'unknown';

export interface Hello {
  type: 'hello';
  protocol: number;
  token: string;
  browser: { family: BrowserFamily; name: string; version: string };
  extension: { version: string; manifestVersion: 2 | 3 };
  /** Methods this browser can actually serve — e.g. no `page.screenshot` on Epiphany. */
  capabilities: Method[];
  /**
   * Why it cannot serve a method, per method, in a sentence an agent can act on (issue #31).
   *
   * The list alone leaves the agent guessing: "this browser cannot do it" and "this browser is not
   * allowed to do it" call for different next moves — the second is a person to ask, the first is
   * another tool. So the extension supplies the reason once, at hello, and the bridge passes it on
   * instead of inventing a sentence that would be right for one method and wrong for the next.
   */
  unsupported?: Partial<Record<Method, string>>;
  /**
   * The `AgentSession.instance` the person disconnected on this port, if any. A bridge that IS
   * that instance closes with `CLOSE.dismissed` instead of welcoming; any other bridge ignores it.
   */
  dismissed?: string;
}

export interface Welcome {
  type: 'welcome';
  protocol: number;
  bridge: { version: string };
  /** The connection's id, as the agent will see it in `browsers_list`. */
  connectionId: string;
  /** Which agent session this bridge serves. Absent from bridges older than ADR 0007. */
  session?: AgentSession;
  /** The person's desktop, as far as the bridge can read it. Optional: older bridges omit it. */
  desktop?: DesktopInfo;
  /** Absent from bridges older than ADR 0025; `null` means "bound, nobody initialised yet". */
  client?: McpClient | null;
  /** Absent from bridges older than ADR 0025. Excludes the browser being welcomed. */
  browsers?: SiblingBrowser[];
}

/** The MCP client on the other end of this bridge's stdio, as it named itself in the handshake. */
export interface McpClient {
  /** `clientInfo.name`, cleaned like a session label: "claude-code", "LM Studio". */
  name: string;
  /** `clientInfo.version`, if it sent one. */
  version?: string;
}

/** The other browsers on this same bridge, as the bridge sees them. Names, nothing more. */
export interface SiblingBrowser {
  /** `hello.browser.name`, cleaned like a session label: "Firefox", "Chrome". */
  name: string;
  /** False once the bridge has seen it go (`BridgeStatus.disconnected`): the dashed card. */
  connected: boolean;
}

export interface TabInfo {
  tabId: number;
  windowId: number;
  /** Active tab of its window. */
  active: boolean;
  /** Its window is the one the person focused last — together with `active`: what they see. */
  focusedWindow: boolean;
  /** Host only, even when everything else is redacted. Null for non-web pages. */
  host: string | null;
  level: Level;
  /** Present only when the origin's level is at least `read`. */
  url?: string;
  title?: string;
  /** Position in its window, from 0 — what `tabs.move` takes. */
  index?: number;
  pinned?: boolean;
  /** Tab group, where the browser has them; absent when the tab is in none. */
  groupId?: number;
  /** This session opened the tab itself and may use it freely (ADR 0034). Absent otherwise. */
  own?: true;
}

/** One element `page.find` / `page.wait` found: a ref for fill/click and the outline line for it. */
export interface FoundElement {
  ref: string;
  description: string;
  /** The role was worked out from behaviour (a custom element that acts like a button), not declared. */
  derived?: true;
}

/** One row of a list, as the page shows it. The text is the row's own, clipped. */
export interface PageRow {
  index: number;
  text: string;
}

/** Tabs to act on: explicit ids, or every tab of one window. */
export interface TabSelection {
  tabIds?: number[];
  windowId?: number;
}

export interface MethodMap {
  'tabs.list': { params: Record<string, never>; result: { tabs: TabInfo[] } };
  'tabs.active': { params: Record<string, never>; result: { tab: TabInfo | null } };
  /**
   * What WOULD happen if `method` ran on this page — asked without running it (issue #27).
   *
   * The gating state is the person's: the feature switches, the level for the origin, the browser's
   * host grant, and whether a write would be confirmed. All of it is in the extension and none of
   * it is visible to the agent before the call, so a refusal used to be the only way to learn it.
   *
   * `url` and `tabId` name the same thing two ways and exactly one belongs here: a method with no
   * page behind it takes neither. A `tabId` is resolved to the tab's own URL in the EXTENSION, not
   * in the bridge — the bridge cannot read a tab, and a URL the bridge guessed would be a gate on
   * the wrong page.
   */
  'access.check': {
    params: { method: Method; url?: string; tabId?: number };
    result: AccessCheck;
  };
  'page.read': {
    params: { tabId: number; maxChars?: number };
    result: { url: string; title: string; text: string; truncated: boolean };
  };
  'page.outline': {
    params: { tabId: number; maxItems?: number };
    result: { url: string; title: string; outline: string; count: number; truncated: boolean };
  };
  'page.find': {
    /**
     * Elements by role + accessible name (+ text), from the same element model and ref registry
     * as `page.outline`. With `meta`, a `<meta>` check instead: answers a count only.
     */
    params: { tabId: number; maxResults?: number; meta?: MetaQuery } & ElementQuery;
    result: {
      url: string;
      matches: FoundElement[];
      count: number;
      truncated: boolean;
      /** One line per cross-origin frame the policy kept out of the walk (issue #153). */
      withheld?: string[];
    };
  };
  'page.wait': {
    /** Until the document has loaded, or until an element matching the query is there. */
    params: { tabId: number; for: 'load' | ElementQuery; timeoutMs?: number };
    result: { waitedMs: number; match?: FoundElement } & Quiet;
  };
  'page.expect': {
    /**
     * Assert a STATE and report what was seen instead. Give a `ref` (one element, in this document
     * or in a frame) or a `query` (every element of that kind), and at least one condition.
     *
     * The point over `page_wait` is the answer: a failed assertion says what it found — the states
     * the elements are actually in, their values, how many — so the next move is a decision and not
     * another read of the page.
     *
     * `hidden` on a query means NO match is visible, which is what "wait for the spinner to go"
     * means; every other state means AT LEAST ONE match is in it.
     */
    params: {
      tabId: number;
      ref?: string;
      query?: ElementQuery;
      state?: ExpectState;
      value?: string;
      text?: string;
      count?: number;
      timeoutMs?: number;
    };
    result: {
      pass: boolean;
      /** The expectation, in words — so a failure names what was wanted, not just the code. */
      expected: string;
      /** What was there instead. Present on a failure, and the reason this method exists. */
      seen: string;
      /** How many elements the query matched in the document that decided it. */
      matches: number;
      /** Which document decided it: the tab's own, or `b2` and the frame number. */
      frame: number;
      waitedMs: number;
    };
  };
  'page.screenshot': { params: { tabId: number }; result: { dataUrl: string } };
  /**
   * A document the page links to. `ref` is a link from `page.outline`; `url` must be on the tab's
   * own origin. The bytes come back base64 over the bridge — nothing is written to disk in the
   * browser, so the person's download folder stays theirs.
   */
  'page.download': {
    params: { tabId: number; ref?: string; url?: string; maxBytes?: number };
    result: { url: string; filename: string; mime: string; size: number; base64: string };
  };
  /**
   * The rows of a list the page shows (ADR 0018): table rows, list items, and the row components a
   * framework wraps them in. A virtual-scroll list only renders what is on screen, so the page is
   * scrolled through to collect the rest; `match` stops at the first row whose text contains it and
   * returns that row's ref (the only row whose ref is worth having, since the rest are recycled).
   */
  'page.rows': {
    params: { tabId: number; match?: string; maxRows?: number };
    result: {
      rows: PageRow[];
      count: number;
      truncated: boolean;
      ref?: string;
      /** One line per frame the policy keeps out; rows come from the top document only (issue #153). */
      withheld?: string[];
    };
  };
  /**
   * Click something that hands over a document, and get the document (ADR 0018). The page does the
   * fetching with its own session; the agent never sees a token or a header. What the click may
   * produce is bounded by `judgeCapture` (core/download.ts): a blob or a link of the tab's own
   * origin, or a page on a sister origin of the same site — and the per-site level is checked for
   * THAT origin too. Needs `write` on the tab (it is a click) and the Download switch.
   */
  'page.capture': {
    params: {
      tabId: number;
      ref: string;
      maxBytes?: number;
      timeoutMs?: number;
      /** How long to wait for a file the browser saves itself to finish (default 30000). */
      downloadTimeoutMs?: number;
    };
    result: {
      url: string;
      filename: string;
      mime: string;
      size: number;
      base64: string;
      /**
       * How the page handed it over: an anchor click, a tab it opened, or a file it saved out of
       * sight (the optional "save" switch, ADR 0019), or a file the browser saved itself
       * (`download`: no bytes come back, `base64` is empty and `download` says what became of it).
       */
      via: 'link' | 'tab' | 'save' | 'download';
      download?: DownloadOutcome;
    };
  };
  'page.fill': {
    params: { tabId: number; ref: string; text: string; as?: 'text' | 'html'; mode?: 'replace' | 'append' };
    /**
     * `stuck`: the field held the text when read back (`retried`: only after a second write).
     * The value itself is never in the answer, only its length.
     */
    result: { ref: string; stuck: boolean; retried: boolean; length: number } & Acted;
  };
  /**
   * Type a one-time code the person sent into a one-time-code field (ADR 0020). The result carries
   * the LENGTH, never the code: nothing the agent receives or any log holds it.
   */
  'page.enterCode': {
    params: { tabId: number; ref: string; code: string };
    result: { ref: string; length: number };
  };
  /**
   * Decode the QR code a login page shows for the person to scan (ADR 0022). Reached only by the
   * recipe runner — there is no tool for it — and its `text` is a session challenge: it goes to the
   * person through the messenger and nowhere else. Never logged, never in an error.
   */
  'page.readQr': {
    params: { tabId: number; name?: string[] };
    result: { text: string };
  };
  /**
   * The browser's own sign-in dialog (HTTP Basic or Digest) a tab is waiting on (ADR 0033). It is
   * not part of any page, so no outline or read shows it. `pending: false` is the normal answer.
   */
  'page.authChallenge': {
    params: { tabId: number };
    result: {
      pending: boolean;
      challenge?: { host: string; realm: string; scheme: string; isProxy: boolean; ageMs: number };
      note?: string;
    };
  };
  /**
   * Answer that dialog: cancel it, or sign in with a user name and password the person gave the
   * agent (ADR 0033). The password is in the params and nowhere else: not in the result, not in an
   * error, not in the activity log. The person confirms every login in a browser window.
   */
  'page.authRespond': {
    params: { tabId: number; action: 'login' | 'cancel'; username?: string; password?: string };
    result: { action: 'login' | 'cancel'; host: string; realm: string; submitted: boolean };
  };
  'page.click': {
    params: { tabId: number; ref: string };
    result: { ref: string; fallback?: 'element.click' } & Acted;
  };
  /**
   * Put local files into a file field (ADR 0027). The agent names paths; the bridge checks them
   * against the person's upload folder and sends the bytes here as `files`. The result carries names,
   * sizes and types only, never the content.
   */
  'page.upload': {
    params: { tabId: number; ref: string; files: UploadFile[] };
    result: {
      ref: string;
      /** `input`: a file field was filled. `drop`: no field belonged to the ref, so a drag-and-drop was sent. */
      via: 'input' | 'drop';
      files: UploadedFile[];
      accepted: boolean;
      /** `input` only: the page emptied the field after its change event, i.e. it consumed the files. */
      cleared?: boolean;
    } & Acted;
  };
  /**
   * A key, or text typed one character at a time.
   *
   * `ref` is optional on purpose: without it the keys go wherever the page's focus already is, which
   * is what a person pressing a key does and the only way to reach a widget that took focus itself.
   * `key` is one key (`Enter`, `Tab`, `ArrowDown`, `a`, `Control+s`); `text` types a string, one
   * key per character, for a page that reacts to each one.
   *
   * The events are UNTRUSTED and perform no browser default action, so the page agent reproduces
   * the ones it can (the text appears, Enter submits, Tab moves on) — see `press` in page-agent.ts
   * for exactly what that covers and what it does not.
   */
  /**
   * Move the person's own tab: to a URL, or through its history.
   *
   * A URL needs `read` on the site it names, exactly like `tabs.open` — otherwise an agent that
   * just read something could carry it off in the query string of a site nobody allowed. A history
   * move names no URL (no browser API can ask where a history entry points), so the bound there is
   * the tab itself, and a landing below `read` comes back as `forbidden` naming the origin.
   */
  'page.navigate': {
    params: { tabId: number; url?: string; navigation?: Navigation; timeoutMs?: number };
    /**
     * `moved: false` says the tab did NOT move — in practice because there is no history entry to go
     * back to, which Chromium reports by refusing the move. It is in the answer rather than left to
     * be inferred, because an agent that read "ok" for a `back` that did nothing goes on to read the
     * page it believed it had left. `reason` then carries the browser's own words for it.
     */
    result: {
      url: string | null;
      title: string;
      navigation: Navigation;
      moved: boolean;
      /** Why the tab did not move, in the browser's words. Absent when it did. */
      reason?: string;
      waitedMs: number;
    };
  };
  /**
   * What the tab requested, newest first — the question behind "the button did nothing".
   *
   * A page's console cannot be read by an extension at all, so this is what there is: what went out,
   * what came back, and the browser's own `net::ERR_*` when nothing did. URLs arrive without query
   * and fragment (`network.ts`) — a per-call opt-out was refused, because a token in a query is the
   * one thing in a request log that must not be the agent's choice to see.
   */
  'page.network': {
    params: { tabId: number; limit?: number; since?: number };
    result: {
      requests: NetworkRow[];
      /** How many the tab's log holds, so "50 of 200" is visible rather than implied. */
      kept: number;
      /** True when rows were dropped to hold the cap — the log is a tail, not a history. */
      truncated: boolean;
      /** Why the log is empty when the person expects it not to be (feature off, no grant). */
      note?: string;
    };
  };
  /**
   * The scripts the tab and its workers loaded: list them, search their text, read around a hit
   * (issue #234). Code the site serves to every visitor, fetched without the person's cookies.
   */
  'page.sources': {
    params: {
      tabId: number;
      action: SourceAction;
      pattern?: string;
      literal?: boolean;
      urlFilter?: string;
      context?: number;
      maxHits?: number;
      url?: string;
      offset?: number;
      length?: number;
    };
    result: {
      action: SourceAction;
      scripts: SourceRow[];
      hits: SourceHit[];
      /** Scripts whose text was searched. */
      searched: number;
      /** True when hits, scripts or the time budget cut the answer short. */
      truncated: boolean;
      slice?: { url: string; offset: number; text: string; total: number; more: boolean };
      note?: string;
    } & Quiet;
  };
  'page.press': {
    params: { tabId: number; ref?: string; key?: string; text?: string; times?: number };
    result: { ref: string | null; key?: string; text?: string; times: number } & Acted;
  };
  /** Choose options in a `<select>`, by value or by the text a person reads. `add` keeps the rest. */
  'page.select': {
    params: { tabId: number; ref: string; values: string[]; add?: boolean };
    result: { ref: string; selected: string[] } & Acted;
  };
  /** Set a checkbox, a radio or a `role=checkbox` widget. Absent `checked` means checked. */
  'page.check': {
    params: { tabId: number; ref: string; checked?: boolean };
    result: { ref: string; checked?: boolean; changed?: boolean; clicked?: boolean } & Acted;
  };
  'page.evaluate': {
    /**
     * The agent's own code, run in the page (ADR 0012). The script is a function BODY, so `return`
     * gives the result; `beifahrer` is in scope with find/click/fill/read/outline, so a script can
     * act through the same vocabulary a recipe has instead of reaching for the DOM blind.
     *
     * `world: 'isolated'` (the default) sees the DOM, not the page's JavaScript objects.
     * `world: 'main'` runs in the page's own world, where the site's objects are — only where the
     * browser offers it, else `unsupported`.
     */
    params: {
      tabId: number;
      script: string;
      world?: ScriptWorld;
      /** Cap on the JSON result. Bounded by the bridge either way. */
      maxChars?: number;
    };
    result: { url: string; world: ScriptWorld; value: unknown; truncated: boolean };
  };
  /** `newWindow`: in a window of its own instead of the person's current one. */
  'tabs.open': {
    params: { url: string; active?: boolean; newWindow?: boolean };
    result: { tab: TabInfo };
  };
  'tabs.move': {
    /** `index` -1 = end of the window. Several tabs keep their given order from `index` on. */
    params: { tabIds: number[]; index: number; windowId?: number };
    result: { tabs: TabInfo[] };
  };
  'tabs.pin': { params: { tabIds: number[]; pinned: boolean }; result: { tabs: TabInfo[] } };
  'tabs.close': { params: TabSelection; result: { closed: number } };
  'tabs.group': {
    params: { tabIds: number[]; groupId?: number; title?: string; color?: GroupColor; collapsed?: boolean };
    result: { groupId: number };
  };
  'tabs.ungroup': { params: { tabIds: number[] }; result: { tabs: TabInfo[] } };
  'windows.create': {
    /** New tabs from `tabs` (each URL needs `read`), existing tabs moved over by `tabIds`, or both. */
    params: { tabs?: { url: string; pinned?: boolean }[]; tabIds?: number[] };
    result: { windowId: number; tabs: TabInfo[] };
  };
  'sessions.save': {
    params: { name: string; windows?: 'all' | number[] };
    result: { session: SessionSummary; skipped: number };
  };
  'sessions.list': { params: { name?: string }; result: { sessions: SessionSummary[] } };
  'sessions.restore': {
    params: { name: string; into?: 'new-windows' | 'current' };
    result: { windowIds: number[]; opened: number; skipped: number };
  };
  'sessions.delete': { params: { name: string }; result: { deleted: boolean } };
  'sessions.define': {
    params: { name: string; windows: { tabs: { url: string; pinned?: boolean }[] }[] };
    result: { session: SessionSummary };
  };
  'sessions.recentlyClosed': { params: { maxResults?: number }; result: { closed: ClosedSummary[] } };
  'sessions.restoreClosed': { params: { sessionId: string }; result: { windowId?: number; tabs: TabInfo[] } };
}

export type Params<M extends Method> = MethodMap[M]['params'];
export type Result<M extends Method> = MethodMap[M]['result'];

export interface Request<M extends Method = Method> {
  type: 'request';
  id: number;
  method: M;
  params: Params<M>;
}

export type ErrorCode =
  /** The policy does not allow it. Carries origin + levels so the agent can ask the person. */
  | 'forbidden'
  /** The person declined in the confirmation window, or let it time out. */
  | 'denied'
  | 'not_found'
  /** This browser cannot do it (see `Hello.capabilities`). */
  | 'unsupported'
  | 'invalid'
  | 'timeout'
  | 'failed'
  /** The person paused beifahrer in the browser. Every method answers this until they resume. */
  | 'paused'
  /** The person switched off the feature this method belongs to. `feature` names it. */
  | 'feature_disabled'
  /** The tab is waiting on the browser's own sign-in dialog (ADR 0033); `page_auth_status` has it. */
  | 'auth_required';

export interface WireError {
  code: ErrorCode;
  message: string;
  origin?: string | null;
  have?: Level;
  need?: Level;
  feature?: Feature | null;
}

export type Response =
  | { type: 'response'; id: number; ok: true; result: unknown }
  | { type: 'response'; id: number; ok: false; error: WireError };

/**
 * What the extension says about itself after it was welcomed, and again on every change (ADR 0030):
 * two booleans for the person's window, never for the agent. `allSites` is "a wildcard grant is
 * live". Nothing else rides along: no host, level, grant target, duration or time.
 */
export interface State {
  type: 'state';
  paused: boolean;
  allSites: boolean;
}

export type ExtensionFrame = Hello | Response | { type: 'ping' } | ChunkFrame | State;
export type BridgeFrame =
  | Welcome
  | Request
  | { type: 'pong' }
  | { type: 'session'; label: string; client?: McpClient | null }
  | { type: 'desktop'; desktop: DesktopInfo }
  | { type: 'browsers'; browsers: SiblingBrowser[] };

const FAMILIES: BrowserFamily[] = ['firefox', 'chromium', 'epiphany', 'safari', 'unknown'];

/** Validate a hello frame. Returns a reason string on failure — used in the close frame. */
export function parseHello(raw: unknown): Hello | string {
  const h = raw as Partial<Hello> | null;
  if (!h || h.type !== 'hello') return 'first frame must be hello';
  if (h.protocol !== PROTOCOL_VERSION) return `protocol ${String(h.protocol)} ≠ ${PROTOCOL_VERSION}`;
  if (typeof h.token !== 'string' || h.token.length === 0) return 'missing token';
  const b = h.browser;
  if (!b || !FAMILIES.includes(b.family as BrowserFamily) || typeof b.name !== 'string') return 'bad browser';
  const e = h.extension;
  if (!e || (e.manifestVersion !== 2 && e.manifestVersion !== 3)) return 'bad extension';
  if (!Array.isArray(h.capabilities)) return 'bad capabilities';
  if (h.unsupported !== undefined && (typeof h.unsupported !== 'object' || h.unsupported === null))
    return 'bad unsupported';
  if (h.dismissed !== undefined && typeof h.dismissed !== 'string') return 'bad dismissed';
  return h as Hello;
}

/** The two bits of a `state` frame; a field that is not a boolean is absent, i.e. unknown. */
export interface ReportedState {
  paused?: boolean;
  allSites?: boolean;
}

/** Validate a `state` frame (bridge side). Null when it is no state frame at all. */
export function parseState(raw: unknown): ReportedState | null {
  const f = raw as Partial<Record<keyof State, unknown>> | null;
  if (!f || typeof f !== 'object' || f.type !== 'state') return null;
  return {
    ...(typeof f.paused === 'boolean' ? { paused: f.paused } : {}),
    ...(typeof f.allSites === 'boolean' ? { allSites: f.allSites } : {}),
  };
}

// --- agent sessions (ADR 0007) ---------------------------------------------------------------

/**
 * Which agent session a bridge serves, as the person sees it in the popup. Every agent session
 * runs its own bridge on its own port, so this identifies the bridge too.
 */
export interface AgentSession {
  /** "claude-code · werkstatt": the MCP client's name and the working directory's basename. */
  label: string;
  pid: number;
  /**
   * Random per bridge process. A person who disconnects a session dismisses THIS instance: a new
   * bridge on the same port has another one and is welcome again.
   */
  instance: string;
  /** ISO 8601. */
  startedAt: string;
}

/** A connected browser as the agent sees it. The extension's token never leaves the bridge. */
export interface ConnectedBrowser {
  id: string;
  browser: Hello['browser'];
  extension: Hello['extension'];
  capabilities: Method[];
  /**
   * The methods this browser left out, and why — so an agent can tell "not allowed" (ask the
   * person) from "cannot" (use another tool) without spending a call to find out (issue #31).
   */
  unsupported?: Partial<Record<Method, string>>;
  /** ISO 8601. */
  connectedAt: string;
}

/**
 * A browser that was connected and is not any more, and WHY. The two causes call for opposite next
 * moves (issue #28): `person` is the person disconnecting this session in the browser — their
 * decision (ADR 0005), so ask them — while `lost` is a closed socket or a browser that went away,
 * possibly transient, so check again. Absent while a browser is connected and after a new one
 * arrives.
 */
export interface BrowserGone {
  by: 'person' | 'lost';
  /** The connection as `browsers_list` names it: "Firefox 155.0 (e12cd41c)". */
  browser: string;
  /** ISO 8601. */
  at: string;
}

/** What one bridge reports about itself and its browsers: what `browsers_list` is built from. */
export interface BridgeStatus {
  port: number;
  version: string;
  session: AgentSession;
  browsers: ConnectedBrowser[];
  disconnected?: BrowserGone;
}

export const SESSION_LABEL_MAX = 80;

/** C0/C1 controls, DEL and the bidi marks and overrides: one session could pose as another. */
function isUnsafe(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

/**
 * A label fit to show in the browser: printable, one line, capped. The bridge is the agent's side,
 * so the extension treats its label as untrusted text (and renders it as text, never markup).
 * Null when nothing printable is left.
 */
export function cleanSessionLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const flat = Array.from(raw, (ch) => (isUnsafe(ch.codePointAt(0)!) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return null;
  return flat.length > SESSION_LABEL_MAX ? `${flat.slice(0, SESSION_LABEL_MAX - 1)}…` : flat;
}

/**
 * The default label: who is asking (the MCP client's name, or the command) and where (the
 * basename of the working directory), e.g. "claude-code · werkstatt".
 */
export function defaultSessionLabel(client: string, cwd: string): string {
  const dir =
    cwd
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ||
    cwd ||
    '/';
  return cleanSessionLabel(`${client} · ${dir}`) ?? 'beifahrer';
}

/**
 * The MCP client of a `session` or `welcome` frame. `undefined` stays `undefined` (an older bridge
 * says nothing), `null` is "nobody initialised yet", anything unreadable is `undefined` too:
 * cosmetic, never a reason to close the socket (ADR 0025 § 8).
 */
export function parseMcpClient(raw: unknown): McpClient | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'object') return undefined;
  const c = raw as Partial<McpClient>;
  const name = cleanSessionLabel(c.name);
  if (!name) return undefined;
  const version = cleanSessionLabel(c.version);
  return { name, ...(version ? { version } : {}) };
}

/** The sibling browsers of a frame; a bad entry costs a card, a non-array costs the field. */
export function parseSiblingBrowsers(raw: unknown): SiblingBrowser[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SiblingBrowser[] = [];
  for (const entry of raw) {
    const name = cleanSessionLabel((entry as Partial<SiblingBrowser> | null)?.name);
    if (!name) continue;
    out.push({ name, connected: (entry as SiblingBrowser).connected !== false });
  }
  return out;
}

function parseAgentSession(raw: unknown): AgentSession | null {
  const s = raw as Partial<AgentSession> | null;
  if (!s || typeof s !== 'object') return null;
  const label = cleanSessionLabel(s.label);
  if (!label || typeof s.pid !== 'number' || typeof s.instance !== 'string' || !s.instance) return null;
  if (typeof s.startedAt !== 'string') return null;
  return { label, pid: s.pid, instance: s.instance.slice(0, 64), startedAt: s.startedAt };
}

/**
 * Validate a welcome (extension side). A bridge from before ADR 0007 sends no `session`; it is
 * accepted, and the extension shows it as an unnamed session.
 */
export function parseWelcome(raw: unknown): Welcome | null {
  const w = raw as Partial<Welcome> | null;
  if (!w || w.type !== 'welcome' || typeof w.connectionId !== 'string') return null;
  if (!w.bridge || typeof w.bridge.version !== 'string') return null;
  const session = w.session === undefined ? undefined : parseAgentSession(w.session);
  if (session === null) return null;
  // Cosmetic: a desktop the extension cannot read is dropped, never a reason to refuse the bridge.
  const desktop = parseDesktop(w.desktop);
  const client = parseMcpClient(w.client);
  const browsers = parseSiblingBrowsers(w.browsers);
  return {
    type: 'welcome',
    protocol: typeof w.protocol === 'number' ? w.protocol : PROTOCOL_VERSION,
    bridge: { version: w.bridge.version },
    connectionId: w.connectionId,
    ...(session ? { session } : {}),
    ...(desktop.accent ? { desktop } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(browsers ? { browsers } : {}),
  };
}

/** The bridge listens on 127.0.0.1 only; this re-checks the peer address anyway. */
export function isLoopbackAddress(address: string | undefined | null): boolean {
  if (!address) return false;
  return /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address) || address === '::1';
}

/** Validate a response frame from the extension. */
export function parseResponse(raw: unknown): Response | null {
  const r = raw as Partial<Response> | null;
  if (!r || r.type !== 'response' || typeof r.id !== 'number') return null;
  if (r.ok === true) return r as Response;
  if (r.ok === false) {
    const err = (r as { error?: Partial<WireError> }).error;
    if (err && typeof err.code === 'string' && typeof err.message === 'string') return r as Response;
  }
  return null;
}

/**
 * Constant-time comparison of the pairing token. The bridge only listens on loopback, but a
 * comparison that returns early leaks the matching prefix length to any local process that can
 * time it, and doing it right costs nothing.
 */
export function tokensEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * Origins a browser puts on a WebSocket handshake started by an extension. A web page cannot
 * send any of these — so a page that opens ws://127.0.0.1 is refused before the token is even
 * looked at.
 */
export function isExtensionOrigin(origin: string | undefined | null): boolean {
  if (!origin) return false;
  return /^(moz-extension|chrome-extension|ephy-webextension|safari-web-extension):\/\/[A-Za-z0-9-]+$/.test(
    origin,
  );
}

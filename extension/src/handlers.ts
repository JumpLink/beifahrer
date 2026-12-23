/**
 * What each protocol method does in the browser — and the gate in front of every one of them.
 *
 * Order for every method, and it is the whole security model:
 *   1. paused? (`preflight`, in `runMethod`) — the person's kill switch refuses everything;
 *   2. the feature switch (`preflight`, in `runMethod`) — one per capability (features.ts);
 *   3. the policy (`decide`) — the person's per-origin level, widened by their temporary grants
 *      (ADR 0010); below it, the person may be asked on demand (access-prompt.ts);
 *   4. the browser's own host permission — granted by the browser's prompt when the person raised
 *      the level, so even a policy bug cannot reach an origin the browser never opened up;
 *   5. for writes, the confirmation window, unless switched off for that origin.
 * Only then is the page agent injected.
 */

import { browser } from '@wxt-dev/browser';
import {
  ALWAYS_CONFIRM,
  accessCheck,
  isRestrictedUrl,
  restrictedReason,
  type BrowserFamily,
  MAX_WAIT_MS,
  REQUIRED_LEVEL,
  atLeast,
  decide,
  originOf,
  preflight,
  preflightMessage,
  evaluateRequestOf,
  expectationOf,
  resolveMethod,
  type DownloadOutcome,
  judgeCapture,
  judgeDownloadReach,
  refusedOpenMessage,
  levelFor,
  withheldFrameLine,
  parseNetwork,
  parseSources,
  compilePattern,
  sliceText,
  sourceUrl,
  parseElementQuery,
  parseExpect,
  parseKeySpec,
  parseKeyTimes,
  parseNavigate,
  parseOneTimeCode,
  REDACTED_CODE,
  authRequiredMessage,
  describeChallenge,
  parseAuthRespond,
  parseMetaQuery,
  parseRef,
  namespaceRefs,
  scriptPreview,
  selectRows,
  type ElementQuery,
  type ExpectRequest,
  type FoundElement,
  type Navigation,
  type ParsedRef,
  toTabInfo,
  waitAcrossNavigation,
  withRule,
  type AccessContext,
  type Level,
  type Method,
  type Params,
  type Policy,
  type Result,
  type TabInfo,
  uploadRefusal,
} from '@beifahrer/core';
import { judge, lookAt, settleTab, type Scope } from './act.ts';
import { requestsStartedSince } from './inflight.ts';
import { askForAccess } from './access-prompt.ts';
import { browserInfo } from './browser-info.ts';
import { track } from './activity.ts';
import { askPerson, type ConfirmAnswer } from './confirm.ts';
import { clickWithFallback } from './click-flow.ts';
import { fail, MethodError } from './errors.ts';
import { hideIndicator } from './indicator.ts';
import { correctFrame, frameByIndex, framesOf, isWebUrl, type FrameRow } from './frames.ts';
import { fetchDocument } from './fetch-document.ts';
import { loadGrants, settle } from './grants.ts';
import { networkAvailable, rowsOf } from './network.ts';
import { cancelAuth, challengeFor, handBack, httpAuthAvailable, loginAuth, pauseHold } from './http-auth.ts';
import { listSources, searchSources, sourcesAvailable, textOf } from './sources.ts';
import { savesAvailable, watchSaves, type Save } from './saves.ts';
import { askPage, inject, installChooserHookInPage } from './inject.ts';
import { decodeQr, type QrCandidate } from './qr.ts';
import { loadSettings, originPattern, saveSettings } from './settings.ts';
import { adoptOpenedTabs, claimTab, isOwnCall, opensOwnTab, ownsTab } from './own-tabs.ts';
import type { PageRequest } from './page-messages.ts';
import { groupApi, sessionsApi } from './sessions-store.ts';
import { tabHandlers } from './tab-handlers.ts';

export { MethodError } from './errors.ts';

const MAX_TEXT = 100_000;

function tabIdOf(params: unknown): number {
  const tabId = (params as { tabId?: unknown } | null)?.tabId;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId))
    return fail('invalid', 'tabId must be an integer');
  return tabId;
}

/**
 * The ref the caller named, checked but not yet resolved to a frame.
 *
 * `b2e12` is a ref inside a frame: each frame runs its own page agent with its own registry, so
 * `e12` exists once per frame and those are different elements. The frame is part of the ref rather
 * than a second parameter, because an ambiguous ref in a WRITE is a click on the wrong element — in
 * a frame on another origin, a write in the name of a site the person never allowed.
 */
function refOf(params: unknown): string {
  const ref = (params as { ref?: unknown } | null)?.ref;
  const parsed = parseRef(ref);
  if (typeof parsed === 'string') return fail('invalid', parsed);
  return ref as string;
}

async function focusedWindowId(): Promise<number | null> {
  try {
    const win = await browser.windows.getLastFocused();
    return win?.id ?? null;
  } catch {
    // Epiphany implements windows.getLastFocused, but a browser with no window open (all closed,
    // background still alive) rejects instead of answering null. "No window" is a real answer here.
    return null;
  }
}

/**
 * The tabs the page opens from `openerId` from now on, each as soon as it has an address.
 *
 * A new tab starts as `about:blank` and gets its URL a moment later, so the address is taken from the
 * update, not from the creation. `take` hands over the first one that has a real address, once. When
 * the browser does not say who opened a tab, any new tab is a candidate: `judgeCapture` still decides
 * whether it may be read, and a stranger's tab fails that.
 */
function watchOpenedTabs(openerId: number): {
  take(): { tabId: number; url: string } | undefined;
  stop(): void;
} {
  const candidates = new Set<number>();
  const ready: { tabId: number; url: string }[] = [];
  const real = (url: string | undefined): url is string =>
    !!url && url !== 'about:blank' && url !== 'about:newtab';
  const onCreated = (tab: { id?: number; openerTabId?: number; url?: string }): void => {
    if (tab.id === undefined || (tab.openerTabId !== undefined && tab.openerTabId !== openerId)) return;
    candidates.add(tab.id);
    if (real(tab.url)) ready.push({ tabId: tab.id, url: tab.url });
  };
  const onUpdated = (id: number, change: { url?: string }): void => {
    if (candidates.has(id) && real(change.url)) {
      candidates.delete(id);
      ready.push({ tabId: id, url: change.url });
    }
  };
  browser.tabs.onCreated.addListener(onCreated);
  browser.tabs.onUpdated.addListener(onUpdated);
  return {
    take: () => ready.shift(),
    stop: () => {
      browser.tabs.onCreated.removeListener(onCreated);
      browser.tabs.onUpdated.removeListener(onUpdated);
    },
  };
}

async function getTab(tabId: number) {
  try {
    return await browser.tabs.get(tabId);
  } catch {
    return fail('not_found', `no tab ${tabId} — call tabs_list for current ids`);
  }
}

async function hasHostPermission(origin: string): Promise<boolean> {
  return browser.permissions.contains({ origins: [originPattern(origin)] });
}

/** Who sent the request being served: the agent session, as the person sees it (ADR 0007). */
export interface CallContext {
  /** The session's label (from its bridge: untrusted text, shown only as text). */
  session?: string;
  /** The extension's own id for the session's connection, which session-bound grants name. */
  sessionId?: string;
  /** Set when an "Allow once" let this call through: its host access is given back after it. */
  settleAfter?: boolean;
  /**
   * The origins an "Allow once" opened for THIS call, with their level: `page.wait` passes the
   * gate up to three times, and one call is one "once".
   */
  once?: Map<string, Level>;
  /** The browser family, read once per call, so pages the browser closes to extensions are known. */
  family?: BrowserFamily;
  /** The person's `ownTabs` switch is on (ADR 0034), read once per call with the other settings. */
  ownTabs?: boolean;
  /** …and what this call is about is a tab the session opened itself (own-tabs.ts). */
  own?: boolean;
  /** The one tab an `own` call is about; absent for a call that opens one. */
  ownTabId?: number;
}

/** Own right now, not when the call began: the person may take the tab over while it waits. */
const stillOwn = (ctx: CallContext): boolean =>
  ctx.own === true && (ctx.ownTabId === undefined || ownsTab(ctx.ownTabId, ctx.sessionId));

export const accessOf = (ctx: CallContext, own = stillOwn(ctx)): AccessContext => ({
  now: Date.now(),
  ...(ctx.sessionId ? { session: ctx.sessionId } : {}),
  ...(ctx.family ? { family: ctx.family } : {}),
  ...(own ? { own } : {}),
});

/** The same for ONE tab of a list, where each tab has its own answer. */
const accessToTab = (ctx: CallContext, tabId: number | undefined): AccessContext =>
  accessOf(ctx, ctx.ownTabs === true && ownsTab(tabId, ctx.sessionId));

function refuse(
  method: Method,
  decision: { origin: string | null; have: Level; need: Level; askable?: boolean; restricted?: boolean },
): never {
  const where = decision.origin ?? 'this page';
  if (decision.restricted)
    return fail('forbidden', restrictedReason(decision.origin, method), {
      origin: decision.origin,
      have: decision.have,
      need: decision.need,
    });
  return fail(
    'forbidden',
    !decision.origin
      ? `${method} is not possible on a non-web page (browser-internal, local file or extension page).`
      : decision.askable === false
        ? `the person blocked ${where} in Beifahrer (level "none"); ${method} needs "${decision.need}". ` +
          'Do not ask for it again unless the person brings it up.'
        : `${where} is at level "${decision.have}" in Beifahrer; ${method} needs "${decision.need}". ` +
          'Ask the person to raise it in the Beifahrer toolbar popup on that tab.',
    { origin: decision.origin, have: decision.have, need: decision.need },
  );
}

/**
 * Steps 3 and 4 of the gate. Returns the origin and whether a write must be confirmed.
 *
 * Below the site's level, or without the browser's grant for it, the person may be asked
 * (access-prompt.ts) — never for a non-web page or a site they blocked. An access that only a
 * prompt's answer allowed always confirms its writes: a prompt is one question about one site.
 */
async function gate(
  method: Method,
  url: string | undefined,
  policy: Policy,
  ctx: CallContext,
): Promise<{ origin: string; confirm: boolean }> {
  const decision = decide(policy, method, url, accessOf(ctx));
  if (!decision.allow && !decision.askable) return refuse(method, decision);
  const origin = originOf(url)!;
  // Asked on demand is a branch of its own, so it has to carry the ALWAYS_CONFIRM rule itself. It
  // happens to be true there for every write (including a script) because the level IS write — but
  // that is a coincidence of this method's level, not the rule, and a future ALWAYS_CONFIRM method
  // at another level would otherwise pass through unconfirmed.
  const always = ALWAYS_CONFIRM.has(method);
  const granted = await hasHostPermission(origin);
  // `decide` has already applied the switch that silences THIS method (ADR 0016): a script reads
  // `confirmScripts` there and a write `confirmWrites`, so nothing may be OR-ed onto it here.
  if (decision.allow && granted) return { origin, confirm: decision.confirm };
  const need = decision.allow ? REQUIRED_LEVEL[method]! : decision.need;
  const onceLevel = ctx.once?.get(origin);
  const answer =
    onceLevel && atLeast(onceLevel, need)
      ? 'once'
      : await askForAccess({ label: ctx.session, sessionId: ctx.sessionId }, origin, need);
  if (answer === 'once') {
    ctx.settleAfter = true;
    (ctx.once ??= new Map()).set(origin, need);
  }
  // An access only a prompt's answer opened is quiet for nothing: the answer was one question about
  // one site, not the person's own switch. Where the level was already there and the prompt only
  // brought the host permission, the person's own rule or grant still speaks.
  if (answer && (await hasHostPermission(origin)))
    return {
      origin,
      confirm: decision.allow ? decision.confirm : always || need === 'write',
    };
  if (!decision.allow) return refuse(method, decision);
  return fail(
    'forbidden',
    `the browser has not granted Beifahrer access to ${origin} (the level is set, the browser permission is ` +
      'missing — it was probably revoked in the browser settings). Ask the person to set the level again in the popup.',
    { origin },
  );
}

/**
 * Ask ONE frame and return its data.
 *
 * `frame` 0 is the page's own document. Above that it is a frame the person has ALLOWED at this
 * method's level — the caller gates it, because only the caller knows the method and its level, and
 * a check in here would have to guess which method it is serving.
 *
 * Every answer comes back in the frame's namespace: the agent inside a frame hands out bare `e12`,
 * and the agent on the other side of the bridge must not be able to tell that from a ref in the
 * page's own document. That is done on the serialized text rather than on the parsed object, so it
 * covers the ref, a ref inside a `description`, and anything else the page's answer carries.
 */
async function page(
  tabId: number,
  ctx: CallContext,
  req: PageRequest,
  /** The BROWSER's frame number to send to. 0 is the top document. */
  frame = 0,
  /**
   * beifahrer's frame number, which is what its refs are namespaced with.
   *
   * Two numbers, because they are not the same thing: Firefox numbers a frame `10737418241` and a
   * ref is something an agent reads, so the send uses the browser's id and the NAME uses ours.
   * Defaulting to `frame` is what kept this from being visible: the top document is 0 in both, so
   * every call without a frame looked right while a frame's refs came out named after an internal
   * counter — which is a ref the agent cannot use and `parseRef` correctly refuses.
   */
  refFrame = frame,
): Promise<Record<string, unknown>> {
  // The session names itself on the in-page pill.
  const ask = ctx.session ? { ...req, session: ctx.session } : req;
  const res = await askPage(tabId, ask, frame).catch(async (err: Error) => {
    // Firefox words a restricted page as a missing host permission, which sends an agent looking
    // for a permission nobody can give. Only on a host on the browser's list: anywhere else the
    // same words mean the person's grant is really missing.
    if (/Missing host permission/i.test(err.message)) {
      const url = await getTab(tabId).then(
        (t) => t.url,
        () => undefined,
      );
      if (isRestrictedUrl(ctx.family, url))
        return fail('forbidden', restrictedReason(originOf(url), req.beifahrer));
    }
    return fail('failed', `could not reach the page: ${err.message}`);
  });
  if (!res)
    return fail('not_found', frame === 0 ? 'the page did not answer' : `frame ${frame} did not answer`);
  if (!res.ok) return fail(res.code, res.message);
  if (refFrame === 0) return res.data;
  return namespace(res.data, refFrame);
}

/** Put a frame's answer into the agent's namespace, wherever its refs appear. */
function namespace(data: Record<string, unknown>, frame: number): Record<string, unknown> {
  return JSON.parse(namespaceRefs(JSON.stringify(data), frame)) as Record<string, unknown>;
}

/**
 * Which frames of a tab the person has allowed for what is about to happen, and which of those
 * actually answer.
 *
 * The gate is per ORIGIN and per level, exactly as it is for a tab: a frame on a site below `read`
 * is not asked at all, so a page that embeds somebody else's widget does not hand the agent that
 * widget — the same boundary that stopped `all_frames` from being a bypass, now applied deliberately
 * instead of by accident.
 */
/**
 * Ask every known frame where it is, and take its answer as the truth about its origin.
 *
 * Two things are deliberately in this order (issue #32). DISCOVERY comes from the frame announcing
 * itself, because only the browser knows which frames exist. The URL then comes from the frame
 * ITSELF, asked again here, because a frame that is still loading answers `about:blank` and one that
 * navigated answers something else than it did at injection time — and the policy is decided on the
 * URL, so a cached one would gate a frame on an origin it no longer has.
 *
 * Asking before gating sounds backwards, so it is worth being exact about it: the `where` request
 * returns the frame's OWN `location.href` and nothing else. The extension chose where it injected, so
 * it knows this already, no page content crosses the boundary, and the person is asked about
 * something only afterwards. The alternative — gate on the announcement's URL — is a gate that can be
 * wrong, and a gate that can be wrong about an origin is not a gate.
 */
async function locateFrames(tabId: number, pageUrl: string): Promise<FrameRow[]> {
  const out: FrameRow[] = [];
  for (const row of framesOf(tabId, pageUrl)) {
    const url = (await askWhere(tabId, row.frameId)) ?? row.url;
    correctFrame(tabId, row.frameId, url);
    out.push({ ...row, url });
  }
  return out;
}

/** The frames whose OWN origin the person allows at this level. A frame below `read` is not asked. */
function framesAtLevel(rows: FrameRow[], policy: Policy, ctx: CallContext, level: Level): FrameRow[] {
  // `levelFor`, NOT `decide(...).have`. `Decision` is a union, and the two branches carry DIFFERENT
  // fields: the allowed one has `allow` and `confirm` and nothing else, the refused one has `origin`,
  // `have` and `need`. Reading `have` off a decision that allowed is therefore not a wrong value but
  // NO value — and `atLeast(undefined, 'read')` is false, so every allowed frame was dropped while
  // the code read as though it were asking the policy. It is also why this is asked through
  // `levelFor`: the level of an origin is a question with an answer in both cases, where the union
  // only answers it when the answer is "no".
  return rows.filter((row) => atLeast(levelFor(policy, row.url, accessOf(ctx)), level));
}

/**
 * The frames the policy left out get ONE line per origin, naming origin and level, never content
 * (issue #153): silence reads as "this page embeds nothing".
 */
function withheldFrames(
  rows: FrameRow[],
  policy: Policy,
  ctx: CallContext,
  level: Level,
): { frame: number; line: string }[] {
  const kept = new Set(framesAtLevel(rows, policy, ctx, level));
  const named = new Set<string>();
  const out: { frame: number; line: string }[] = [];
  for (const row of rows) {
    const origin = originOf(row.url);
    if (kept.has(row) || !isWebUrl(row.url) || !origin || named.has(origin)) continue;
    named.add(origin);
    out.push({
      frame: row.index,
      line: withheldFrameLine(origin, levelFor(policy, row.url, accessOf(ctx)), level),
    });
  }
  return out;
}

/** The heading that separates one document from the next, in a read and in an outline alike. */
const FRAME_MARK = '— frame: ';

/**
 * Ask every frame the person allows, and what each of them answers.
 *
 * The top document is asked first and always: it is the page the person is looking at, and if it
 * cannot be reached the call is a failure rather than a shorter answer. Each frame after it is
 * asked on its own and contributes a section — and a frame that does not answer is skipped, not
 * failed on, because a frame that was torn down between the announcement and this call is a normal
 * event on a page with adverts on it.
 *
 * `text` and `outline` come back as the page's own text with each frame's text under its URL, which
 * is the arrangement of the page: two frames side by side produce two texts that are visually
 * adjacent and not one text, so running them together would invent an order the page never had.
 */
async function readAcrossFrames(
  tabId: number,
  ctx: CallContext,
  req: PageRequest,
  policy: Policy,
  level: Level,
): Promise<{ frame: number; data: Record<string, unknown> }[]> {
  const top = await page(tabId, ctx, req);
  // The frames have to be INJECTED INTO before anything can be asked of them: a frame announces
  // itself when its agent appears, and the agent appears when the extension injects. A frame the
  // browser has no host permission for is skipped silently here — measured — which is the FIRST
  // boundary, ahead of the policy: a frame on an origin beifahrer cannot even inject into is not
  // merely unreadable, it has no code in it at all.
  //
  // And if that injection is REFUSED outright, the reason travels into the answer instead of being
  // swallowed: an agent that sees a page full of embeds and is told nothing cannot tell "this page
  // embeds nothing" from "beifahrer could not look inside", and those two need different next moves.
  const injection = await inject(tabId, true).then(
    () => null,
    (err: Error) => `frames could not be reached in this browser: ${err.message}`,
  );
  // Wait for a URL, not for a row. The row arrives with the first injection; the URL arrives when the
  // frame's own document commits, and a frame that is still loading has no origin to ask a policy
  // about. The count of frames the page reports is what "arrived" means, so the wait is derived
  // rather than guessed — a sleep would be too short for a page with thirty embeds and needlessly
  // long for a page with none.
  const expected = Number(top.frames ?? 0);
  let rows: FrameRow[] = [];
  for (let attempt = 0; attempt < 24; attempt++) {
    rows = await locateFrames(tabId, String(top.url ?? ''));
    if (rows.filter((row) => isWebUrl(row.url)).length >= expected) break;
    await sleep(25);
  }
  const out: { frame: number; data: Record<string, unknown> }[] = [
    { frame: 0, data: injection ? { ...top, framesUnavailable: injection } : top },
  ];
  for (const row of framesAtLevel(rows, policy, ctx, level)) {
    // A frame that does not answer is not silently dropped. It is a frame the person's policy ALLOWS
    // and the answer then leaves out, and an agent cannot tell that from a page that embeds nothing
    // — those two need different next moves. The reason travels with the answer instead.
    // `row.frameId` to REACH the frame, `row.index` to NAME it. They are different numbers on
    // purpose — Firefox numbers a frame 10737418241, and a ref is something an agent reads.
    const answer = await page(tabId, ctx, req, row.frameId, row.index).then(
      (data) => ({ data }),
      (err: Error) => ({ err: err.message }),
    );
    // The origin is checked AGAIN, against the one the policy was applied to — not because the first
    // check was wrong, but because between it and this read the frame may have navigated, and a
    // frame that is at a blocked origin now is a frame whose content must not reach the agent. A
    // check and a read are two messages, so there is a window; the answer carries the frame's own
    // `location.href` from the SAME message as its content, which makes that window as small as the
    // platform allows rather than open-ended. The write path has no window at all: `routeFor` asks
    // where the frame is and gates in one step, and the write itself is the next message.
    const said = 'data' in answer ? originOf(String(answer.data.url ?? '')) : null;
    const moved =
      said !== null && said !== originOf(row.url) ? `it moved to ${said} while it was being read` : null;
    out.push(
      'data' in answer && !moved
        ? { frame: row.index, data: answer.data }
        : { frame: row.index, data: { unreadable: moved ?? ('err' in answer ? answer.err : 'unknown') } },
    );
  }
  for (const line of withheldFrames(rows, policy, ctx, level)) {
    out.push({ frame: line.frame, data: { withheld: line.line } });
  }
  return out;
}

/** The `withheld` lines of a walk, as the field a result carries; nothing when none. */
function withheldOf(parts: { data: Record<string, unknown> }[]): { withheld?: string[] } {
  const lines = parts.flatMap((part) => (typeof part.data.withheld === 'string' ? [part.data.withheld] : []));
  return lines.length ? { withheld: lines } : {};
}

/** The frames' text under their URLs, for a read. */
function joinedText(parts: { frame: number; data: Record<string, unknown> }[], top: string): string {
  const head = String(parts[0]?.data.text ?? top);
  const rest = parts
    .slice(1)
    .map((part) =>
      part.data.withheld
        ? String(part.data.withheld)
        : part.data.unreadable
          ? `${FRAME_MARK}${part.data.url ?? 'a frame'}\n— not readable: ${part.data.unreadable}`
          : `${FRAME_MARK}${part.data.url ?? ''}\n${String(part.data.text ?? '').trim()}`,
    )
    .filter((section) => section.trim() !== FRAME_MARK);
  return [head, ...rest].filter(Boolean).join('\n\n').trim();
}

/** The frames' outlines under their URLs, for an outline. */
function joinedOutline(parts: { frame: number; data: Record<string, unknown> }[], top: string): string {
  const head = String(parts[0]?.data.outline ?? top);
  const rest = parts
    .slice(1)
    .map((part) =>
      part.data.withheld
        ? String(part.data.withheld)
        : part.data.unreadable
          ? `${FRAME_MARK}${part.data.url ?? 'a frame'}\n— not readable: ${part.data.unreadable}`
          : `${FRAME_MARK}${part.data.url ?? ''}\n${String(part.data.outline ?? '').trim()}`,
    )
    .filter((section) => section.trim() !== FRAME_MARK);
  return [head, ...rest].filter(Boolean).join('\n');
}

/**
 * Which document a ref points into, that document's OWN origin, and whether the person must confirm.
 *
 * This is the centre of issue #32 and the reason the frame is in the ref. A frame on another origin
 * is a different site: the page's level does not carry into it, so the policy is asked about the
 * FRAME's URL, and the confirmation window shows the FRAME's origin — the origin in which the write
 * happens, which is the whole point of asking. A page that embeds a comment widget therefore cannot
 * have the widget written to through the page's permission, and that is deliberate: granting the
 * page does not grant the things inside it.
 */
async function routeFor(
  method: Method,
  tabId: number,
  ref: string,
  policy: Policy,
  ctx: CallContext,
): Promise<{ frame: number; index: number; ref: string; origin: string; confirm: boolean }> {
  const parsed = parseRef(ref) as ParsedRef;
  if (parsed.frame === 0) return routeForTop(method, tabId, policy, ctx, parsed.local);
  // The ref names beifahrer's frame number; the browser's own number is looked up behind it and never
  // reaches the wire in a ref. (frames.ts: Firefox numbers a frame 10737418241, so a ref built from
  // the browser's id is neither short nor comparable — and the agent is the one reading it.)
  const here = (await getTab(tabId)).url ?? '';
  const found = frameByIndex(tabId, parsed.frame, here);
  if (!found) {
    // What IS there, because "gone" alone sends an agent looking in the page. The usual reasons are
    // all worth naming in one line: the page changed since the ref was given, the frame was torn
    // down, or the frame is on an origin below Read and was never asked.
    const known = framesOf(tabId, here);
    fail(
      'not_found',
      `frame b${parsed.frame} is not part of this page's frame set (${known.length} frame${known.length === 1 ? '' : 's'}: ${
        known.map((r) => `b${r.index}`).join(', ') || 'none readable'
      }). Call page_outline again for a ref in a frame.`,
    );
  }
  const row: FrameRow = found;
  // Ask the frame where it is NOW, not what it said when it was injected. A write is the one thing
  // that must never be gated on a remembered origin: a frame that navigated from a site the person
  // allowed to one they did not would otherwise be written to under the OLD site's permission, and
  // the confirmation window would name the old site too.
  const url = (await askWhere(tabId, row.frameId)) ?? row.url;
  correctFrame(tabId, row.frameId, url);
  const { origin, confirm } = await gate(method, url, policy, ctx);
  return { frame: row.frameId, index: row.index, ref: parsed.local, origin, confirm };
}

/** The top document as a route: the same shape, so a refless call reads like a ref'd one. */
async function routeForTop(
  method: Method,
  tabId: number,
  policy: Policy,
  ctx: CallContext,
  local = '',
): Promise<{ frame: number; index: number; ref: string; origin: string; confirm: boolean }> {
  const tab = await getTab(tabId);
  const { origin, confirm } = await gate(method, tab.url, policy, ctx);
  return { frame: 0, index: 0, ref: local, origin, confirm };
}

/** A frame's own `location.href`, or null when it does not answer. Never throws. */
async function askWhere(tabId: number, frame: number): Promise<string | null> {
  const answer = await askPage(tabId, { beifahrer: 'where' }, frame).catch(() => undefined);
  if (!answer?.ok) return null;
  const url = answer.data.url;
  return typeof url === 'string' && url !== '' ? url : null;
}

/**
 * The sentence the person reads before a write happens, per action.
 *
 * "Fill a field" is not enough for a key press: a press can SUBMIT a form, and the person is the
 * one who has to recognise that from the window. So the keys, the values or the state go into the
 * window, not just the field's name — the same reason a script's whole text is shown (ADR 0012).
 */
type WriteAction = 'fill' | 'enterCode' | 'upload' | 'click' | 'press' | 'select' | 'check';

/**
 * One document's answer to a `page.expect` query, with the beifahrer frame number it came from.
 *
 * 0 is the page itself. The pairing is only ever made HERE, because a page agent cannot know which
 * frame of several it is (see the `frame.expect` note in the handler).
 */
interface Answered {
  index: number;
  data: Record<string, unknown>;
}

/**
 * How long ONE document is given to answer a `page.expect` query, when the extension is the one
 * waiting. Below the 250 ms between rounds, so a document's own timer is never what makes the next
 * round late, and far below any caller's timeout, so the caller's deadline is the only clock that
 * decides how long the whole assertion takes.
 */
const EXPECT_PROBE_MS = 50;

/** What the confirm window may show of the agent's own text: enough to judge, never a wall. */
const WINDOW_PREVIEW_CHARS = 200;

function clipForWindow(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > WINDOW_PREVIEW_CHARS ? `${flat.slice(0, WINDOW_PREVIEW_CHARS - 1)}…` : flat;
}

/** "Always allow" on a write: the person says this site needs no asking from now on. */
async function rememberWrites(origin: string): Promise<void> {
  const { policy } = await loadSettings();
  await saveSettings({ policy: withRule(policy, origin, { level: 'write', confirmWrites: false }) });
}

function askWrite(
  origin: string,
  action: WriteAction,
  target: string,
  /** What the person needs to see to judge it: the text, the keys, the values, the new state. */
  detail: string | undefined,
  /** `press`: the detail is text to type rather than a key to press. */
  typed = false,
): Promise<ConfirmAnswer> {
  if (action === 'press') {
    return askPerson({ origin, action, target, text: detail, keys: detail, typed });
  }
  if (action === 'select') {
    return askPerson({ origin, action, target, text: detail, values: detail });
  }
  if (action === 'check') {
    return askPerson({ origin, action, target, state: detail === 'true' ? 'on' : 'off' });
  }
  return askPerson({ origin, action, target, text: detail });
}

async function confirmWrite(
  ctx: CallContext,
  tabId: number,
  origin: string,
  action: WriteAction,
  ref: string,
  detail: string | undefined,
): Promise<void> {
  const target = String((await page(tabId, ctx, { beifahrer: 'describe', ref })).description ?? ref);
  const answer = await askWrite(origin, action, target, detail);
  if (!answer.allow)
    fail('denied', `the person declined the ${action} on ${origin} (or did not answer within two minutes)`);
  if (answer.remember) await rememberWrites(origin);
}

/**
 * Ask before a script runs, showing the person the code (ADR 0012).
 *
 * "An agent wants to run something here" is not a decision anyone can make; the script itself is.
 * The window shows it in full, scrollable — and offers no "Always allow": a site rule must never
 * become a standing permission for code the person has not seen yet. The capability itself is the
 * person's switch, in the browser, and it starts off.
 */
async function confirmScript(ctx: CallContext, origin: string, script: string): Promise<void> {
  const answer = await askPerson({
    origin,
    action: 'script',
    // What is about to happen, in words, for the window's own heading row. The code itself travels
    // in `code` and the window shows that.
    target: scriptPreview(script),
    session: ctx.session,
    code: script,
  });
  if (!answer.allow)
    fail(
      'denied',
      `the person declined the script on ${origin} (or did not answer within two minutes). Do not rephrase and retry: ` +
        'ask them what they want done on this page.',
    );
}

/**
 * Re-check a tab's origin and the person's switches right before a script runs.
 *
 * A confirmation can sit open for two minutes. In that time the tab may navigate — the page can do
 * it itself, and so can the person — so the origin the person said yes to may no longer be the one
 * the call would run in. For `page.fill`/`page.click` a stale ref simply fails afterwards; a script
 * has no ref to go stale, so this is where the check belongs. The pause and the level are re-read
 * for the same reason: Stop pressed while the window was up must stop this call too, which is the
 * promise ADR 0005 makes.
 *
 * It runs whether or not a window was open (ADR 0016). Without one there is no two minutes of
 * reading, but the origin the decision was made on still has to be the origin the script runs in —
 * a decision about this page is not a decision about whatever the tab moves to next.
 */
async function stillTheSameOrigin(tabId: number, origin: string, method: Method): Promise<void> {
  const where = (await getTab(tabId)).url;
  const moved = originOf(where);
  if (moved !== origin)
    return fail(
      'forbidden',
      `the tab moved to ${moved ?? 'another page'} while the person was answering. ` +
        `The answer was about ${origin}, so nothing runs here — ask again for where the tab is now.`,
      { origin: moved, need: REQUIRED_LEVEL[method] ?? undefined },
    );
  const { paused } = await loadSettings();
  if (paused) return fail('paused', preflightMessage({ allow: false, code: 'paused' }, method));
}

/** A query from the agent, validated with the same rules a recipe's queries are (find.ts). */
function queryOf(raw: unknown): ElementQuery {
  const query = parseElementQuery(raw);
  return typeof query === 'string' ? fail('invalid', query) : query;
}

/** Only the query keys of a `page.find` call — tabId and the options are not part of it. */
function findQueryOf(params: Record<string, unknown>): ElementQuery {
  const { tabId: _t, maxResults: _m, meta: _meta, browser: _b, ...query } = params;
  return queryOf(query);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Settling looks at a tab at `read`, the level of `page.wait` — and asks the policy again every time. */
function scopeOf(tabId: number, policy: Policy, ctx: CallContext): Scope {
  return { tabId, allows: (url) => decide(policy, 'page.wait', url, accessOf(ctx)).allow };
}

/**
 * Run a write and say what it did: look at the document before, run it, wait for the page to be
 * quiet, look again (`change`, `settled`, `ms`). A write that failed throws before the wait.
 */
async function acted(
  tabId: number,
  policy: Policy,
  ctx: CallContext,
  frame: number,
  run: () => Promise<Record<string, unknown>>,
  ref?: string,
): Promise<Record<string, unknown>> {
  const scope = scopeOf(tabId, policy, ctx);
  const before = (await lookAt(scope, frame, ref)).probe;
  const stopAdopting = stillOwn(ctx) && ctx.sessionId ? adoptOpenedTabs(tabId, ctx.sessionId) : undefined;
  try {
    const data = await run();
    return { ...data, ...(await judge(scope, frame, before, ref)) };
  } finally {
    stopAdopting?.();
  }
}

/**
 * Wait until the tab's document has loaded. Polls `tabs.get`: Epiphany fires no
 * `tabs.onUpdated`, so polling is the one path that works everywhere (issue #2).
 *
 * For a tab that is ALREADY loading, which is the only caller (`page.wait`): a tab counts as loaded
 * from the moment its last load ended until one begins, so this cannot tell "loaded" from "has not
 * started yet". `waitForNavigation` below exists for exactly that difference and says why.
 */
async function waitForLoad(tabId: number, deadline: number): Promise<void> {
  for (;;) {
    const tab = await getTab(tabId);
    if (tab.status === 'complete') return;
    if (Date.now() >= deadline) fail('timeout', `tab ${tabId} did not finish loading in time`);
    await sleep(200);
  }
}

/**
 * Wait for the load that a navigation we JUST asked for produces — not merely for a loaded tab.
 *
 * The distinction is not academic. A tab reports `complete` from the moment its last load finished
 * until it starts loading again, so a plain `waitForLoad` right after `tabs.goBack` returns
 * immediately: the browser has been told to go back and has not done it yet. Measured — `back`
 * answered `ok`, and the next `page_read` still showed the page we had come FROM. So this watches
 * for the transition as well as the end state: a `loading` event, or a URL that is no longer the one
 * the tab had. A reload changes no URL, which is exactly why the event is not optional.
 *
 * And a browser that fires no `tabs.onUpdated` at all (Epiphany, issue #2) can never set that flag,
 * so a grace period accepts the old page afterwards: by then a load that was going to start has.
 */
async function waitForNavigation(
  tabId: number,
  was: string | undefined,
  started: number,
  deadline: number,
): Promise<boolean> {
  let loading = false;
  const onUpdated = (id: number, change: { status?: string }) => {
    if (id === tabId && change.status === 'loading') loading = true;
  };
  browser.tabs.onUpdated.addListener(onUpdated);
  try {
    for (;;) {
      const tab = await getTab(tabId);
      const now = Date.now();
      if (tab.status === 'complete' && (tab.url !== was || loading)) return true;
      // A browser that fires no `tabs.onUpdated` at all (Epiphany, issue #2) can never set that flag,
      // so a grace period accepts the old page afterwards: by then a load that was going to start
      // has. It reports FALSE, because without the event there is nothing that says the tab moved,
      // and saying so is the caller's business rather than this function's guess.
      if (tab.status === 'complete' && now - started > 2_000) return false;
      if (now >= deadline) fail('timeout', `tab ${tabId} did not finish loading in time`);
      await sleep(150);
    }
  } finally {
    browser.tabs.onUpdated.removeListener(onUpdated);
  }
}

/**
 * How long a new tab is given to show a URL that is really there. Bounded and quiet: the tab EXISTS,
 * so failing the call would be a lie about something that did happen, and the fallback below still
 * answers with the URL the agent asked for.
 */
const TAB_URL_COMMIT_MS = 3_000;

/**
 * The URL the BROWSER really has for a tab that was just opened, or the one that was asked for.
 *
 * A new tab's URL is not committed when `tabs.create` answers — measured on Firefox, where the tab
 * comes back as `about:blank`. The answer used to paper over that (`tab.url || params.url`), so the
 * agent was told about the site it had asked for while the browser still had no page there. And the
 * NEXT call is the one that pays: every page call is gated on the tab's own URL, which has no origin
 * yet, so a `page_read` of a just-opened tab sees nothing and a `page_navigate` on it refuses with
 * "not possible on a non-web page" — for a tab that is on the site the agent opened a moment ago.
 *
 * So this waits for the URL to become a real one, and for nothing else: not for the load to finish
 * (a slow page is a slow page, and `page.wait` is what waits), and not for a particular URL either —
 * a site that redirects commits the target, which is a page just as real. Giving up is quiet: the tab
 * EXISTS, and failing a call whose tab exists would be a lie about something that did happen.
 */
async function committedUrl(opened: { id?: number; url?: string }, asked: string): Promise<string> {
  if (typeof opened.id !== 'number' || isWebUrl(opened.url ?? '')) return opened.url || asked;
  const deadline = Date.now() + TAB_URL_COMMIT_MS;
  for (;;) {
    await sleep(100);
    const tab = await getTab(opened.id);
    const url = tab.url;
    if (typeof url === 'string' && isWebUrl(url)) return url;
    if (Date.now() >= deadline) return opened.url || asked;
  }
}

/** A new tab, in the person's current window or in a window of its own. */
async function openTab(url: string, active: boolean, newWindow: boolean) {
  if (!newWindow) return browser.tabs.create({ url, active });
  // Firefox for Android has tabs and no windows.
  if (typeof browser.windows?.create !== 'function')
    return fail('unsupported', 'this browser cannot open a window of its own; open a tab instead');
  const win = await browser.windows.create({ url, focused: active });
  const tab = win?.tabs?.[0] ?? (await browser.tabs.query({ windowId: win!.id! }))[0];
  return tab ?? fail('failed', 'the browser opened a window without a tab');
}

type Handler<M extends Method> = (params: Params<M>, policy: Policy, ctx: CallContext) => Promise<Result<M>>;

/**
 * Read the file a page saved out of sight, then take the browser's own copy away (ADR 0019).
 *
 * The order is the point: when the blob cannot be read (a page that revokes it right after the
 * click, or a file over the bound) the browser's copy is the only one there is, so it stays and the
 * agent is told, instead of the person losing the file and the agent getting nothing.
 */
async function takeSave(
  tabId: number,
  ctx: CallContext,
  save: Save,
  saves: { discard(save: Save): Promise<void> },
  maxBytes: number,
): Promise<Result<'page.capture'>> {
  let doc: Record<string, unknown>;
  try {
    doc = await page(tabId, ctx, { beifahrer: 'download', url: save.url, maxBytes });
  } catch (err) {
    const why = (err as { message?: string }).message ?? String(err);
    return fail(
      'failed',
      `the page saved a file out of sight, but capture could not read it (${why}). The browser's own ` +
        'copy was left in its downloads folder. A page that revokes the blob right after the click ' +
        'cannot be captured this way. The click already ran: do not repeat it.',
    );
  }
  await saves.discard(save);
  return { ...doc, via: 'save' } as unknown as Result<'page.capture'>;
}

/**
 * A file the browser saved by itself (issue #126): no bytes to hand over, so the answer is what
 * became of the download. Waiting for its end is bounded by `downloadTimeoutMs`; a browser that asks
 * where to save shows up as `dialog` or `interrupted` with the reason (issue #127).
 */
async function reportNative(
  save: Save,
  saves: { finish(save: Save, waitMs: number): Promise<DownloadOutcome> },
  waitMs: number,
): Promise<Result<'page.capture'>> {
  const outcome = await saves.finish(save, waitMs);
  const name = outcome.path.split(/[\\/]/).pop() ?? '';
  return {
    url: save.url,
    filename: name,
    mime: outcome.mime,
    size: outcome.bytes,
    base64: '',
    via: 'download',
    download: outcome,
  };
}

/**
 * A link that leaves the document's origin. Two ways on (`judgeDownloadReach`), and the level on the
 * TARGET's own origin is asked before a byte is fetched: the tab's permission does not cover it.
 */
async function fetchElsewhere(
  target: string,
  from: string,
  maxBytes: number,
  policy: Policy,
  ctx: CallContext,
): Promise<Record<string, unknown>> {
  const reach = judgeDownloadReach(target, from, (origin) => {
    const rule = policy.origins[origin];
    return !!rule && atLeast(rule.level, 'read');
  });
  if (!reach.ok) return fail('invalid', reach.message);
  await gate('page.download', reach.url, policy, ctx);
  const got = await fetchDocument(reach.url, maxBytes);
  if ('error' in got) return fail(got.error, got.message);
  return got as unknown as Record<string, unknown>;
}

const handlers: { [M in Method]: Handler<M> } = {
  async 'tabs.list'(_params, policy, ctx) {
    const [tabs, focused] = await Promise.all([browser.tabs.query({}), focusedWindowId()]);
    return {
      tabs: tabs
        // Chromium: a tab still loading has an empty `url` and its target in `pendingUrl`.
        .map((t) => toTabInfo({ ...t, url: t.url || t.pendingUrl }, policy, focused, accessToTab(ctx, t.id)))
        .filter((t): t is TabInfo => t !== null),
    };
  },

  async 'tabs.active'(_params, policy, ctx) {
    const focused = await focusedWindowId();
    const query =
      focused !== null ? { active: true, windowId: focused } : { active: true, currentWindow: true };
    const [tab] = await browser.tabs.query(query);
    return { tab: tab ? toTabInfo(tab, policy, focused, accessToTab(ctx, tab.id)) : null };
  },

  /**
   * What would happen if `method` ran on this page (issue #27). It GATHERS and the core decides:
   * the switches, the policy with its grants, the browser's own host grant and what this browser
   * cannot do at all. Nothing here opens a window, asks the person or touches a page — the answer
   * is a description, and describing is not doing.
   *
   * The tab's URL is read HERE and not in the bridge: only the extension can see a tab, and a
   * question asked about the wrong page would be a gate on a page nobody is looking at.
   */
  async 'access.check'(params, policy, ctx) {
    const raw = params as unknown as Record<string, unknown>;
    // The page comes first and the method second, so even a name the policy has never heard of is
    // refused about a real page. An unknown name cannot turn that into access — it only refuses.
    // `url` wins over `tabId`: the caller who names a URL is asking about that URL, and resolving
    // the tab as well would answer a different question.
    const tabId = raw.tabId === undefined ? null : tabIdOf(params);
    const url = typeof raw.url === 'string' ? raw.url : tabId !== null ? (await getTab(tabId)).url : null;
    const named = resolveMethod(raw.method);
    const origin = originOf(url);
    // No grant is consulted for a method that touches no page, and none exists to consult for a URL
    // with no origin: null says "the question does not apply here", which is not the same as "no".
    const need = named === null ? null : REQUIRED_LEVEL[named];
    const hostGranted = origin !== null && need !== null ? await hasHostPermission(origin) : null;
    const check = accessCheck({
      features: (await loadSettings()).features,
      policy,
      ctx: accessOf(ctx),
      method: named ?? (typeof raw.method === 'string' ? raw.method : String(raw.method)),
      url,
      unsupported: named === null ? null : (unsupportedReasons()[named] ?? null),
      hostGranted,
    });
    // A method name the policy table does not know: refused, never answered by guesswork.
    if (typeof check === 'string') return fail('invalid', check);
    return check;
  },

  async 'page.read'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const tab = await getTab(tabId);
    await gate('page.read', tab.url, policy, ctx);
    const maxChars = Math.min(Math.max(Number(params.maxChars) || 20_000, 100), 200_000);
    // A frame on an origin the person allows is part of the page the person is reading, so it is
    // part of its text. A frame they did not allow is not asked at all (issue #32).
    const parts = await readAcrossFrames(tabId, ctx, { beifahrer: 'read', maxChars }, policy, 'read');
    const head = parts[0].data;
    const text = joinedText(parts, '');
    return {
      url: String(head.url ?? tab.url ?? ''),
      title: String(head.title ?? ''),
      text,
      truncated: text.length > maxChars || parts.slice(1).some((p) => p.data.truncated === true),
    } as Result<'page.read'>;
  },

  async 'page.download'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const tab = await getTab(tabId);
    await gate('page.download', tab.url, policy, ctx);
    const raw = params as unknown as Record<string, unknown>;
    const ref = typeof raw.ref === 'string' ? refOf(params) : undefined;
    const url = typeof raw.url === 'string' ? raw.url : undefined;
    // 10 MB covers a scanned letter or a statement; the ceiling keeps one document from filling
    // the bridge. The page checks it again against the bytes it actually got.
    const maxBytes = Math.min(Math.max(Number(raw.maxBytes) || 10_000_000, 1_000), 25_000_000);
    // A link inside a frame is fetched by that frame, in the tab's session and against the FRAME's
    // origin — a document reached from another site must not be pulled through the page's grant.
    const route = ref
      ? await routeFor('page.download', tabId, ref, policy, ctx)
      : { frame: 0, index: 0, ref: undefined as string | undefined, origin: '', confirm: false };
    const doc = await page(
      tabId,
      ctx,
      { beifahrer: 'download', ref: route.ref, url, maxBytes },
      route.frame,
      route.index,
    );
    if (typeof doc.elsewhere !== 'string') return doc as unknown as Result<'page.download'>;
    return (await fetchElsewhere(
      doc.elsewhere,
      route.origin || tab.url || '',
      maxBytes,
      policy,
      ctx,
    )) as Result<'page.download'>;
  },

  /**
   * Decode the login QR code on the page, for the recipe runner to hand to the person (ADR 0022).
   * `read` on the tab's origin and its own switch. The pixels come from the page's elements, so the
   * tab need not be the active one; what is decoded is never put in an error or a log line.
   */
  async 'page.readQr'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const tab = await getTab(tabId);
    await gate('page.readQr', tab.url, policy, ctx);
    const raw = params as unknown as Record<string, unknown>;
    const name = Array.isArray(raw.name)
      ? raw.name.filter((n): n is string => typeof n === 'string' && n.trim() !== '').slice(0, 10)
      : undefined;
    const data = await page(tabId, ctx, { beifahrer: 'qr', name });
    const candidates = (data.candidates ?? []) as QrCandidate[];
    const text = decodeQr(candidates);
    if (text === null)
      return fail(
        'not_found',
        `no QR code could be read: ${candidates.length} image(s) looked at, ${String(data.unreadable ?? 0)} could not be read from the page (a cross-origin image cannot)`,
      );
    return { text } as Result<'page.readQr'>;
  },

  /**
   * Is the tab waiting on the browser's own sign-in dialog (ADR 0033)? Gated on the ORIGIN THAT ASKS,
   * not the tab's URL: while a challenge is open the tab still shows the page it came from.
   */
  async 'page.authChallenge'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    await getTab(tabId);
    if (!httpAuthAvailable())
      return {
        pending: false,
        note: 'this browser cannot hold a sign-in dialog for an agent',
      } as Result<'page.authChallenge'>;
    const challenge = challengeFor(tabId);
    if (!challenge) return { pending: false } as Result<'page.authChallenge'>;
    await gate('page.authChallenge', challenge.origin, policy, ctx);
    return {
      pending: true,
      challenge: describeChallenge(challenge, Date.now()),
    } as Result<'page.authChallenge'>;
  },

  /**
   * Cancel the dialog, or sign in with credentials the person gave the agent. A login always asks:
   * the window names host, realm and user name, and never receives the password. A declined or
   * unanswered confirmation hands the dialog back to the browser, so the person can still type.
   */
  async 'page.authRespond'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const { tabId: _t, browser: _b, ...rest } = params as unknown as Record<string, unknown>;
    const answer = parseAuthRespond(rest);
    if (typeof answer === 'string') return fail('invalid', answer);
    await getTab(tabId);
    const challenge = challengeFor(tabId);
    if (!challenge) return fail('not_found', 'no browser sign-in dialog is waiting on this tab');
    const route = await gate('page.authRespond', challenge.origin, policy, ctx);
    if (answer.action === 'cancel') {
      if (!cancelAuth(tabId)) return fail('not_found', 'the sign-in dialog is gone');
      return {
        action: 'cancel',
        host: challenge.host,
        realm: challenge.realm,
        submitted: false,
      } as Result<'page.authRespond'>;
    }
    // Stop the hold's clock while the person reads; a no hands the dialog back.
    pauseHold(tabId);
    const asked = await askPerson({
      origin: route.origin,
      action: 'httpAuth',
      target: challenge.host,
      text: answer.username,
      realm: challenge.realm,
      session: ctx.session,
    });
    if (!asked.allow) {
      handBack(tabId);
      return fail(
        'denied',
        `the person declined the sign-in at ${challenge.host} (or did not answer within two minutes). The browser's own dialog is back for them.`,
      );
    }
    // The person said yes to THIS challenge; a newer one on the tab is another question.
    if (challengeFor(tabId)?.at !== challenge.at || !loginAuth(tabId, answer.username, answer.password))
      return fail('not_found', 'the sign-in dialog changed or went away while the person was deciding');
    return {
      action: 'login',
      host: challenge.host,
      realm: challenge.realm,
      submitted: true,
    } as Result<'page.authRespond'>;
  },

  async 'page.rows'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const tab = await getTab(tabId);
    await gate('page.rows', tab.url, policy, ctx);
    const raw = params as unknown as Record<string, unknown>;
    const match = typeof raw.match === 'string' && raw.match.trim() ? raw.match.slice(0, 200) : undefined;
    const maxRows = Math.min(Math.max(Number(raw.maxRows) || 200, 1), 1_000);
    const result = (await page(tabId, ctx, {
      beifahrer: 'rows',
      match,
      maxRows,
    })) as unknown as Result<'page.rows'>;
    // Rows are read from the top document only; say which frames the policy keeps out (issue #153).
    await inject(tabId, true).catch(() => undefined);
    const rows = await locateFrames(tabId, tab.url ?? '');
    const lines = withheldFrames(rows, policy, ctx, 'read').map((w) => w.line);
    return lines.length ? { ...result, withheld: lines } : result;
  },

  /**
   * Click a button that hands over a document, and fetch what it handed over (ADR 0018).
   *
   * The click is an ordinary write (route, level, confirmation). What comes out of it is judged by
   * `judgeCapture` — the tab's own blob or origin, or a sister origin of the same site, and for the
   * sister the per-site level is checked on ITS origin before anything is read from it. The bytes
   * are fetched by a page in the browser's own session; no token, cookie or header is ever seen
   * here. A tab the click opened is closed again once its document is taken, and left alone when
   * it was refused.
   */
  async 'page.capture'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const raw = params as unknown as Record<string, unknown>;
    const ref = refOf(params);
    const tab = await getTab(tabId);
    const maxBytes = Math.min(Math.max(Number(raw.maxBytes) || 10_000_000, 1_000), 25_000_000);
    const timeoutMs = Math.min(Math.max(Number(raw.timeoutMs) || 15_000, 1_000), 60_000);
    const downloadTimeoutMs = Math.min(Math.max(Number(raw.downloadTimeoutMs) || 30_000, 1_000), 120_000);
    const route = await routeFor('page.capture', tabId, ref, policy, ctx);
    if (route.frame !== 0)
      return fail('invalid', "a capture works on the tab's own document, not on a frame");
    if (!tab.url) return fail('not_found', 'the tab has no address');
    if (route.confirm) await confirmWrite(ctx, tabId, route.origin, 'click', route.ref, undefined);

    const opened = watchOpenedTabs(tabId);
    // Only with the person's switch, and armed BEFORE the click: the save is announced while the
    // click is still being handled (ADR 0019).
    const saves = (await loadSettings()).features.captureSaves ? watchSaves(tab.url) : undefined;
    try {
      await page(tabId, ctx, { beifahrer: 'capture', ref: route.ref });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const caught = await page(tabId, ctx, { beifahrer: 'captured', waitMs: 400 });
        if (typeof caught.href === 'string') {
          let doc = await page(tabId, ctx, { beifahrer: 'download', url: caught.href, maxBytes });
          if (typeof doc.elsewhere === 'string')
            doc = await fetchElsewhere(doc.elsewhere, tab.url, maxBytes, policy, ctx);
          return { ...doc, via: 'link' } as unknown as Result<'page.capture'>;
        }
        const save = saves?.take();
        if (save) return await takeSave(tabId, ctx, save, saves!, maxBytes);
        const own = saves?.takeNative();
        if (own) return await reportNative(own, saves!, downloadTimeoutMs);
        const hit = opened.take();
        if (!hit) continue;
        const verdict = judgeCapture(hit.url, tab.url);
        if (!verdict.ok) return fail('invalid', refusedOpenMessage(hit.url, verdict.message, hit.tabId));
        let doc: Record<string, unknown>;
        if (verdict.kind === 'blob') {
          doc = await page(tabId, ctx, { beifahrer: 'download', url: hit.url, maxBytes });
        } else {
          // The same level a call on that origin would need, asked of THAT origin: reaching the
          // sister is not covered by the permission for the tab it was reached from.
          await gate('page.download', hit.url, policy, ctx);
          doc = await page(hit.tabId, ctx, { beifahrer: 'download', url: hit.url, maxBytes });
        }
        await browser.tabs.remove(hit.tabId).catch(() => undefined);
        return { ...doc, via: 'tab' } as unknown as Result<'page.capture'>;
      }
      return fail(
        'failed',
        `nothing was handed over within ${timeoutMs} ms: the click produced no download link and opened no tab. ` +
          'Is the page logged in, and is this the button that downloads? If the browser saved a file ' +
          'on its own, the page started that download out of sight (ADR 0019). If the browser is set to ask ' +
          'where to save, its dialog may be waiting for the person and no download exists until they answer: ' +
          (saves
            ? savesAvailable()
              ? 'it was not a blob of this page, so it was left alone.'
              : 'the person switched capturing saves on, but the browser has not granted Beifahrer its downloads permission.'
            : 'the person can switch on "Take hidden downloads" to let capture take it.'),
      );
    } finally {
      opened.stop();
      saves?.stop();
      await page(tabId, ctx, { beifahrer: 'captured', waitMs: 0, disarm: true }).catch(() => undefined);
    }
  },

  async 'page.outline'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const tab = await getTab(tabId);
    await gate('page.outline', tab.url, policy, ctx);
    const maxItems = Math.min(Math.max(Number(params.maxItems) || 400, 10), 2_000);
    // Per frame, not shared: `maxItems` is a bound on the ANSWER, and spending it on the top document
    // would leave a frame with no lines at all. Each frame gets the whole budget and the caller is
    // told the answer was cut.
    const parts = await readAcrossFrames(tabId, ctx, { beifahrer: 'outline', maxItems }, policy, 'read');
    const head = parts[0].data;
    const unavailable = parts[0].data.framesUnavailable;
    const outline = joinedOutline(parts, '') + (unavailable ? `\n— ${unavailable}` : '');
    return {
      url: String(head.url ?? tab.url ?? ''),
      title: String(head.title ?? ''),
      outline,
      count: outline.split('\n').filter((line) => line.trim()).length,
      truncated: parts.length > 1 || parts[0].data.truncated === true,
    } as Result<'page.outline'>;
  },

  async 'page.find'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const raw = params as unknown as Record<string, unknown>;
    const tab = await getTab(tabId);
    await gate('page.find', tab.url, policy, ctx);
    if (raw.meta !== undefined) {
      const meta = parseMetaQuery(raw.meta);
      if (typeof meta === 'string') return fail('invalid', meta);
      return (await page(tabId, ctx, { beifahrer: 'meta', meta })) as unknown as Result<'page.find'>;
    }
    const query = findQueryOf(raw);
    const maxResults = Math.min(Math.max(Number(params.maxResults) || 20, 1), 200);
    // `nth` is counted HERE, across the documents in the order the outline shows them, and every
    // frame is asked WITHOUT it. Left inside the frame it would mean "the third match in that
    // frame", and a recipe asking for "the second Save button" would then get a different element
    // depending on which document it happened to be in — the kind of drift a recipe cannot see.
    const nth = query.nth;
    const frames = await readAcrossFrames(
      tabId,
      ctx,
      {
        beifahrer: 'find',
        query: { ...query, ...(nth === undefined ? {} : { nth: undefined }) },
        maxResults,
      },
      policy,
      'read',
    );
    const matches = frames.flatMap((part) => (part.data.matches as FoundElement[] | undefined) ?? []);
    const wanted = nth === undefined ? matches : nth < matches.length ? [matches[nth]!] : [];
    return {
      url: String(frames[0].data.url ?? tab.url ?? ''),
      matches: wanted.slice(0, maxResults),
      count: wanted.length,
      truncated: wanted.length > maxResults,
      ...withheldOf(frames),
    } as Result<'page.find'>;
  },

  async 'page.wait'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const started = Date.now();
    const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 10_000, 100), MAX_WAIT_MS);
    const deadline = started + timeoutMs;
    const query = params.for === 'load' ? null : queryOf(params.for);
    const tab = await getTab(tabId);
    // Chromium: a tab still loading has an empty `url` and its target in `pendingUrl`. Firefox
    // shows `about:blank` until the first response arrives: there is no site to ask the policy
    // about yet, so the load is awaited first — and the gate asked for where the tab landed.
    // Waiting reveals nothing about a page; the answer is only "loaded", after the gate.
    const blank = tab.status !== 'complete' && (!tab.url || tab.url === 'about:blank') && !tab.pendingUrl;
    if (!blank) await gate('page.wait', tab.url || tab.pendingUrl, policy, ctx);
    await waitForLoad(tabId, deadline);
    if (blank) await gate('page.wait', (await getTab(tabId)).url, policy, ctx);
    if (!query) {
      const quiet = await settleTab(scopeOf(tabId, policy, ctx), { navigation: true });
      return { waitedMs: Date.now() - started, settled: quiet.settled, ms: quiet.ms };
    }
    // The document may have navigated while it loaded: the gate is asked again for where it is NOW.
    const loaded = await getTab(tabId);
    await gate('page.wait', loaded.url, policy, ctx);
    const left = Math.max(deadline - Date.now(), 100);
    // Asked of every allowed frame AT THE SAME TIME, and the first document with a match wins. A
    // frame in which it never appears must not hold the others up, so this is a race and not a
    // sequence — a comment box that opens inside an embedded widget is the case that needs it.
    // The top document is asked across navigations: a wait that began on the page before a submit
    // loses its document, and that is the wait's normal case, not a failure. Every renewed ask is
    // gated again, since the tab may have landed on another origin.
    const attempts = [
      waitAcrossNavigation({
        deadline,
        attempt: (leftMs) => page(tabId, ctx, { beifahrer: 'wait', query, timeoutMs: leftMs }),
        settle: async () => {
          await sleep(200);
          await waitForLoad(tabId, deadline);
          await gate('page.wait', (await getTab(tabId)).url, policy, ctx);
        },
        messageOf: (err) => (err instanceof MethodError ? err.wire.message : undefined),
      }),
      ...framesAtLevel(await locateFrames(tabId, (await getTab(tabId)).url ?? ''), policy, ctx, 'read').map(
        (row) =>
          // `row.index` again: a `wait` that found the element answers with its ref, and a ref from a
          // frame is only usable if it names the frame.
          page(tabId, ctx, { beifahrer: 'wait', query, timeoutMs: left }, row.frameId, row.index).catch(
            () => ({}) as Record<string, unknown>,
          ),
      ),
    ];
    const answers = await Promise.race([
      Promise.all(attempts).then((all) => all.find((a) => a.match)),
      // Nothing anywhere: after the timeout the slowest one answers, and its own message is the one
      // the agent gets — a frame's wording about what it waited for, or the top document's.
      sleep(left).then(() => null),
    ]);
    const data = answers ?? (await Promise.all(attempts)).find((a) => a.match) ?? {};
    const quiet = await settleTab(scopeOf(tabId, policy, ctx));
    return {
      waitedMs: Date.now() - started,
      match: data.match as Result<'page.wait'>['match'],
      settled: quiet.settled,
      ms: quiet.ms,
    };
  },

  async 'page.expect'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const req = parseExpect({
      ref: (params as { ref?: unknown }).ref,
      query: (params as { query?: unknown }).query,
      state: (params as { state?: unknown }).state,
      value: (params as { value?: unknown }).value,
      text: (params as { text?: unknown }).text,
      count: (params as { count?: unknown }).count,
      timeoutMs: params.timeoutMs,
    });
    if (typeof req === 'string') return fail('invalid', req);
    const started = Date.now();
    const want = req as ExpectRequest;

    if (want.ref !== undefined) {
      // A ref says which document, so this is a routed call like any other write — only the gate is
      // `read`. Routing it through the frame table is what keeps a `b2e12` from being resolved in the
      // top document, where the ref would silently point at a different element or at nothing.
      const route = await routeFor('page.expect', tabId, want.ref, policy, ctx);
      const { url: _url, ...answered } = (await page(
        tabId,
        ctx,
        // `route.ref`, the LOCAL ref, and not the one that came in: each document has its own
        // registry, so a `b2e12` handed to the frame is a ref that frame has never heard of — which
        // answers "no element with ref b2e12 in this document" for an element that is right there.
        { beifahrer: 'expect', ...want, ref: route.ref },
        route.frame,
        route.index,
      )) as unknown as Result<'page.expect'> & { url?: string };
      // The page agent names no frame — it is a document and does not know it is one of several. The
      // answer says which document decided, so a `b2e12` that fails inside an embedded widget cannot
      // be read as a statement about the page around it.
      return { ...answered, frame: route.index };
    }

    // A query is asked of every document the person allowed, at the same time, and the first one that
    // satisfies it decides. "Is the spinner gone" and "is there a Save button" are questions about the
    // PAGE, and on a page with an embedded widget the answer may live in either document — while a
    // frame the person did not allow is not asked at all, so it cannot satisfy anything.
    //
    // Each answer is kept WITH the frame number it came from. The documents cannot name themselves —
    // a page agent is a document and does not know it is one of several — so this is the only place
    // the pairing exists, and an answer that could not say which document it was would send an agent
    // looking in the wrong one. The extension's own index, not the browser's: `frame: 2` is what the
    // agent reads and what a `b2e12` is built from.
    //
    // The DOCUMENTS do not wait here, they look once: the clock belongs to the loop below, which is
    // the only place that knows the caller's deadline. Several documents each polling to their own
    // timeout turns one assertion into N long-lived message channels on one tab at once, and a tab
    // that busy stops answering — a call that should take a second then takes the caller's whole
    // timeout. A probe far below the loop's 250 ms spacing keeps every answer short.
    const deadline = started + want.timeoutMs;
    const probe: PageRequest = { beifahrer: 'expect', ...want, timeoutMs: EXPECT_PROBE_MS };
    const attempts = async (): Promise<Answered[]> => {
      // The top document is gated like any page, and on EVERY look: the tab may have moved to another
      // site since the last one. The frames are gated by `framesAtLevel` below.
      const { origin } = await gate('page.expect', (await getTab(tabId)).url, policy, ctx);
      // Injected before the parallel asks, for the same reason `readAcrossFrames` does it: a frame's
      // agent has to be THERE before anything is asked of it, and asking several frames while they
      // are still being injected races the injection rather than the page.
      await inject(tabId, true).catch(() => undefined);
      const here = (await getTab(tabId)).url ?? '';
      const rows = framesAtLevel(await locateFrames(tabId, here), policy, ctx, 'read');
      const all = await Promise.all([
        page(tabId, ctx, probe),
        ...rows.map((row) =>
          page(tabId, ctx, probe, row.frameId, row.index).catch(() => ({}) as Record<string, unknown>),
        ),
      ]);
      // Injecting and finding the frames takes time, and so does a person's answer. Each document says
      // where it is in the SAME message as its answer, so one that moved to another site meanwhile is
      // caught: the page passes that site's gate or the call ends, a frame's answer is dropped.
      const saidUrl = String(all[0]?.url ?? '');
      if (originOf(saidUrl) !== origin) await gate('page.expect', saidUrl, policy, ctx);
      return all.map(({ url, ...data }, i) => {
        const row = i === 0 ? undefined : rows[i - 1];
        const moved = row !== undefined && originOf(String(url ?? '')) !== originOf(row.url);
        return { index: row?.index ?? 0, data: moved ? {} : data };
      });
    };
    let answers = await attempts();
    // Is the condition an ABSENCE or a PRESENCE? It decides how the documents combine, and getting
    // it wrong is a green answer about the wrong thing.
    //
    // "Is the spinner gone?" is about the PAGE, and on a page with an embed every document has to
    // agree: a frame that holds no spinner at all satisfies its half vacuously, and "first document
    // that passes wins" therefore answered "gone" from inside the embed while the page was still
    // showing it — measured, with `frame: 1, matches: 0` in the answer. A presence ("some Save button
    // is enabled") only has to hold ONCE, and asking every document to agree about it would be the
    // mirror-image mistake: the widget's own Save button is exactly the one that satisfies it.
    const absence = want.state === 'hidden' || want.count === 0;
    const satisfied = (all: Answered[]): boolean => {
      // A document that said nothing at all is silence, not a "yes" — and it must not hold an absence
      // open either: a frame torn down mid-call is a normal event, not a reason to wait out the whole
      // timeout on a condition that is already true everywhere else.
      const said = all.filter((a) => typeof a.data.pass === 'boolean');
      return absence ? said.every((a) => a.data.pass === true) : said.some((a) => a.data.pass === true);
    };
    // Retried until the timeout, because a page changes on its own schedule — and re-asked rather
    // than re-used, so a frame that announced itself in the meantime gets its turn in the race.
    //
    // Against `started`, and never against a clock this loop resets itself. A `for` that re-reads the
    // time in its own update expression measures the GAP between two iterations, not the work in
    // them: every iteration then begins 0 ms after the last one ended, the condition holds for as
    // long as the page takes to answer, and the loop runs until the CALLER's own timeout — measured,
    // an assertion that should have answered in 0.6 s held the tab for a minute and never returned.
    // The caller's timeout covers the whole call, the first look included, so `started` is the honest
    // clock and one slow document cannot buy the assertion more time than was asked for.
    while (!satisfied(answers) && Date.now() - started < want.timeoutMs) {
      await sleep(Math.min(250, Math.max(deadline - Date.now(), 1)));
      answers = await attempts();
    }

    const passed = answers.find((a) => a.data.pass === true);
    if (passed)
      return {
        ...passed.data,
        frame: passed.index,
        waitedMs: Date.now() - started,
      } as unknown as Result<'page.expect'>;
    // The failure names what it saw, and WHICH document said so: "nothing here" on the page and "the
    // element is disabled" in the widget need different next moves, and an agent that cannot tell
    // them apart reads the wrong page. The document that FOUND something is the informative one, so
    // it wins over a document that matched nothing at all.
    const deciding = answers.find((a) => Number(a.data.matches ?? 0) > 0) ??
      answers.find((a) => typeof a.data.seen === 'string') ??
      answers[0] ?? { index: 0, data: {} as Record<string, unknown> };
    return {
      pass: false,
      expected: answers[0]?.data.expected ?? expectationOf(want),
      seen: String(deciding.data.seen ?? 'nothing answered'),
      matches: Number(deciding.data.matches ?? 0),
      frame: deciding.index,
      waitedMs: Date.now() - started,
    } as unknown as Result<'page.expect'>;
  },

  async 'page.screenshot'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const tab = await getTab(tabId);
    await gate('page.screenshot', tab.url, policy, ctx);
    // Looked up NOW, not at hello time: Firefox only defines captureVisibleTab once `<all_urls>`
    // is granted, and the person may switch screenshots on while connected.
    if (typeof browser.tabs.captureVisibleTab !== 'function') {
      const granted = await browser.permissions.contains({ origins: ['<all_urls>'] });
      return granted
        ? fail('unsupported', 'this browser cannot take screenshots')
        : fail(
            'forbidden',
            'screenshots are switched off — the person can allow them in the Beifahrer options',
          );
    }
    // The API captures what the window shows, not a tab of our choosing — refusing is honest,
    // switching the person's tab behind their back is not.
    if (!tab.active) {
      return fail(
        'invalid',
        `tab ${tabId} is not the visible tab of its window; screenshots show only what is on screen`,
      );
    }
    // The in-page pill must never end up in the picture: the agent would see beifahrer's own UI.
    await hideIndicator(tabId);
    try {
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { dataUrl };
    } catch (err) {
      return fail(
        'forbidden',
        `the browser refused the screenshot (${(err as Error).message}). Screenshots need the extra "all sites" grant — ` +
          'the person can switch them on in the Beifahrer options.',
      );
    }
  },

  async 'page.fill'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const ref = refOf(params);
    if (typeof params.text !== 'string') return fail('invalid', 'text must be a string');
    if (params.text.length > MAX_TEXT) return fail('invalid', `text is longer than ${MAX_TEXT} characters`);
    const as = params.as === 'html' ? 'html' : 'text';
    const mode = params.mode === 'append' ? 'append' : 'replace';
    // The origin in the gate is the DOCUMENT's: for a ref inside a frame that is the frame's own
    // site, and the confirm window shows it (issue #32).
    const route = await routeFor('page.fill', tabId, ref, policy, ctx);
    if (route.confirm) await confirmWrite(ctx, tabId, route.origin, 'fill', route.ref, params.text);
    return (await acted(tabId, policy, ctx, route.frame, () =>
      page(
        tabId,
        ctx,
        { beifahrer: 'fill', ref: route.ref, text: params.text, as, mode },
        route.frame,
        route.index,
      ),
    )) as unknown as Result<'page.fill'>;
  },

  async 'page.enterCode'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const ref = refOf(params);
    // Checked here as well as in the page: a malformed value should never reach the confirm window.
    const parsed = parseOneTimeCode(params.code);
    if ('error' in parsed) return fail('invalid', parsed.error);
    const route = await routeFor('page.enterCode', tabId, ref, policy, ctx);
    // The window shows the mask, never the code: it is a chat-relayed secret.
    if (route.confirm) await confirmWrite(ctx, tabId, route.origin, 'enterCode', route.ref, REDACTED_CODE);
    return (await page(
      tabId,
      ctx,
      { beifahrer: 'enterCode', ref: route.ref, code: parsed.code },
      route.frame,
      route.index,
    )) as unknown as Result<'page.enterCode'>;
  },

  /**
   * Put the files the bridge read from the person's upload folder into a file field (ADR 0027).
   *
   * The folder check is the bridge's; the gate for the SITE is here, like every write. The window
   * lists name and size of each file, never content, so the person sees what leaves their disk.
   */
  async 'page.upload'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const ref = refOf(params);
    const files = Array.isArray(params.files) ? params.files : [];
    for (const f of files)
      if (!f || typeof f.name !== 'string' || typeof f.base64 !== 'string' || typeof f.mime !== 'string')
        return fail('invalid', 'files must be {name, mime, size, base64}');
    const refusal = uploadRefusal(files.map((f) => ({ size: Math.floor((f.base64.length * 3) / 4) })));
    if (refusal) return fail('invalid', refusal);
    const route = await routeFor('page.upload', tabId, ref, policy, ctx);
    if (route.confirm) {
      const list = files.map((f) => `${f.name} (${Math.ceil(f.size / 1024)} KiB)`).join('\n');
      await confirmWrite(ctx, tabId, route.origin, 'upload', route.ref, list);
    }
    await installChooserHookInPage(tabId, route.frame);
    return (await acted(tabId, policy, ctx, route.frame, () =>
      page(tabId, ctx, { beifahrer: 'upload', ref: route.ref, files }, route.frame, route.index),
    )) as unknown as Result<'page.upload'>;
  },

  async 'page.click'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const ref = refOf(params);
    const route = await routeFor('page.click', tabId, ref, policy, ctx);
    if (route.confirm) await confirmWrite(ctx, tabId, route.origin, 'click', route.ref, undefined);
    // The pointer sequence first; when the page did not change at all, `element.click()` once —
    // custom elements often answer only to that (click-flow.ts).
    const since = Date.now();
    return (await clickWithFallback(
      (fallback) =>
        acted(
          tabId,
          policy,
          ctx,
          route.frame,
          () =>
            page(
              tabId,
              ctx,
              { beifahrer: 'click', ref: route.ref, ...(fallback ? { fallback } : {}) },
              route.frame,
              route.index,
            ),
          route.ref,
        ).then((r) => r as { change: string; fallbackOk?: boolean }),
      // A request the click started means it did something the DOM has not shown yet.
      () => requestsStartedSince(tabId, since),
    )) as unknown as Result<'page.click'>;
  },

  /**
   * Keys, or text typed one character at a time.
   *
   * One of `key` and `text` has to be there: a call with neither presses nothing, and a call with
   * both has no defined order between "press this" and "type this". Refused here rather than
   * guessed, because a guessed order is a keystroke the person did not confirm.
   */
  /**
   * Move the person's own tab.
   *
   * Checked in the order that matters here, and the middle step is the one that is easy to forget:
   * the ORIGIN THE TAB IS ON has to be allowed (that is the page in front of the person, and for a
   * history move it is the only origin there is to ask about), and a URL THE AGENT SUPPLIES needs
   * `read` on its own target, exactly like `tabs.open`. Without the second, an agent that had just
   * read a page could carry it away in the query string of a site nobody ever allowed.
   *
   * Going back or forward cannot be checked that way — no browser API will say where a history
   * entry points — so the bound is what the person can see: the tab, as it is now. Where it LANDS
   * is then asked again, and a destination below `read` is refused with its origin. The tab has
   * moved by then; the answer exists so the agent stops instead of reading a blocked page, which is
   * the whole reason the level table is checked twice here.
   */
  async 'page.navigate'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const { tabId: _t, browser: _b, ...rest } = params as unknown as Record<string, unknown>;
    const req = parseNavigate(rest);
    if (typeof req === 'string') return fail('invalid', req);
    const tab = await getTab(tabId);
    await gate('page.navigate', tab.url, policy, ctx);
    if (req.navigation === 'url' && req.url) {
      const decision = decide(policy, 'page.navigate', req.url, accessOf(ctx));
      if (!decision.allow) {
        const answer =
          decision.askable &&
          (await askForAccess(
            { label: ctx.session, sessionId: ctx.sessionId },
            decision.origin!,
            decision.need,
          )) === 'once'
            ? 'once'
            : null;
        if (answer === 'once') ctx.settleAfter = true;
        if (!decision.allow && !answer) {
          return fail(
            'forbidden',
            `navigating to ${decision.origin ?? req.url} needs level "read" on that site; it is "${decision.have}". ` +
              (decision.askable
                ? 'Ask the person to allow the site first.'
                : 'The person blocked it or it is not a web page.'),
            { origin: decision.origin, have: decision.have, need: decision.need },
          );
        }
      }
    }

    const started = Date.now();
    const deadline = started + req.timeoutMs;
    try {
      if (req.navigation === 'url') await browser.tabs.update(tabId, { url: req.url });
      else if (req.navigation === 'back') await browser.tabs.goBack(tabId);
      else if (req.navigation === 'forward') await browser.tabs.goForward(tabId);
      else await browser.tabs.reload(tabId);
    } catch (err) {
      // For a history move, the browser REFUSING is an answer, not a failure: Chromium rejects
      // `goBack` with "Cannot find a next page in history" when there is no entry, which is the
      // normal state of a tab the person opened at a URL. It is reported as `moved: false` WITH the
      // browser's own words, because swallowing it once taught the wrong lesson: an earlier version
      // caught it and answered `ok`, and an agent then read the page it believed it had left.
      // A url or a reload that is refused IS a failure, and says so.
      if (req.navigation === 'back' || req.navigation === 'forward') {
        return {
          url: tab.url ?? null,
          title: tab.title ?? '',
          navigation: req.navigation as Navigation,
          moved: false,
          reason: (err as Error).message,
          waitedMs: 0,
        };
      }
      return fail('failed', `the browser refused to move the tab: ${(err as Error).message}`);
    }
    // The load is waited for, because a `page_read` right after a goto would otherwise read the
    // document that is on its way out — the same reason `page.wait` waits. `waitForNavigation` and
    // not `waitForLoad`: a tab counts as loaded until it starts loading again, so the plain one
    // would return before `goBack` had even happened.
    const moved = await waitForNavigation(tabId, tab.url, started, deadline);
    const loaded = await getTab(tabId);
    const after = decide(policy, 'page.navigate', loaded.url, accessOf(ctx));
    if (!after.allow) {
      return fail(
        'forbidden',
        `the tab is now on ${after.origin ?? 'another page'}, which is at level "${after.have}" in Beifahrer. ` +
          'The move already happened; nothing on that page may be read, and Beifahrer will not name ' +
          'its path for you.',
        { origin: after.origin, have: after.have, need: after.need },
      );
    }
    // A load event is not "the page is ready": a single-page app is still fetching. 3 s at most.
    const quiet = await settleTab(scopeOf(tabId, policy, ctx), { navigation: true });
    return {
      url: loaded.url ?? null,
      title: loaded.title ?? '',
      navigation: req.navigation as Navigation,
      moved,
      waitedMs: moved ? Date.now() - started : 0,
      settled: quiet.settled,
      ms: quiet.ms,
    };
  },

  /**
   * What the tab requested. The gate is the ordinary one for a read: the tab's own site, at `read`.
   *
   * A request log is about the page, and a page's requests are the page's — so the tab is what the
   * policy is asked about, exactly as for a read or an outline. What the page asked OTHER sites for
   * comes back as host and path, without the query (core/network.ts), so a token in a query cannot
   * travel to the agent through a third party.
   */
  async 'page.network'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const { tabId: _t, browser: _b, ...rest } = params as unknown as Record<string, unknown>;
    const req = parseNetwork(rest);
    if (typeof req === 'string') return fail('invalid', req);
    const tab = await getTab(tabId);
    await gate('page.network', tab.url, policy, ctx);
    const { rows, kept, truncated } = rowsOf(tabId);
    // A person who switched the feature on and got nothing has to be able to tell the three reasons
    // apart, because only one of them is "the page really asked for nothing".
    const note = networkAvailable()
      ? undefined
      : 'the browser has not granted Beifahrer its webRequest permission, so it cannot see requests at all';
    return {
      requests: selectRows(rows, req),
      kept,
      truncated,
      ...(note ? { note } : rows.length === 0 ? { note: 'no requests recorded for this tab yet' } : {}),
    } as unknown as Result<'page.network'>;
  },

  /**
   * The scripts the tab loaded (workers too), searched or sliced (issue #234). The gate is the
   * tab's site at `read`; the text is fetched without cookies (sources.ts), so only code the site
   * serves to every visitor is ever returned.
   */
  async 'page.sources'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const { tabId: _t, browser: _b, ...rest } = params as unknown as Record<string, unknown>;
    const req = parseSources(rest);
    if (typeof req === 'string') return fail('invalid', req);
    const tab = await getTab(tabId);
    await gate('page.sources', tab.url, policy, ctx);
    const base = { action: req.action, scripts: [], hits: [], searched: 0, truncated: false };
    const note = sourcesAvailable()
      ? undefined
      : 'the browser has not granted Beifahrer its webRequest permission, so it cannot see which scripts loaded';
    if (req.action === 'list') {
      const scripts = listSources(tabId, req.urlFilter);
      return {
        ...base,
        scripts,
        ...(note
          ? { note }
          : scripts.length === 0
            ? { note: 'no scripts recorded for this tab yet; reload it after switching the request log on' }
            : {}),
      } as unknown as Result<'page.sources'>;
    }
    if (req.action === 'search') {
      const re = compilePattern(req.pattern!, req.literal);
      if (typeof re === 'string') return fail('invalid', re);
      const found = await searchSources(tabId, re, req);
      return { ...base, ...found, ...(note ? { note } : {}) } as unknown as Result<'page.sources'>;
    }
    const got = await textOf(tabId, req.url!);
    if (got.text === undefined) return fail('not_found', got.error ?? 'unreadable');
    return {
      ...base,
      slice: { url: sourceUrl(req.url!), ...sliceText(got.text, req.offset, req.length) },
    } as unknown as Result<'page.sources'>;
  },

  async 'page.press'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const raw = params as unknown as Record<string, unknown>;
    const ref = raw.ref === undefined ? undefined : refOf(params);
    const key = raw.key;
    const text = raw.text;
    if (key !== undefined && typeof key !== 'string') return fail('invalid', 'key must be a string');
    if (text !== undefined && typeof text !== 'string') return fail('invalid', 'text must be a string');
    if (key === undefined && text === undefined)
      return fail('invalid', 'page.press needs a key ("Enter", "Tab", "Control+a") or text to type');
    if (key !== undefined && text !== undefined)
      return fail('invalid', 'page.press takes a key OR text, not both — call it twice if you mean both');
    if (typeof text === 'string' && text.length > MAX_TEXT)
      return fail('invalid', `text is longer than ${MAX_TEXT} characters`);
    const times = parseKeyTimes(raw.times);
    if (typeof times === 'string') return fail('invalid', times);
    // Parsed here as well as in the page, so a bad key is refused without a round trip and the
    // confirm window can name the key the person is agreeing to.
    if (key !== undefined) {
      const parsed = parseKeySpec(key);
      if (typeof parsed === 'string') return fail('invalid', parsed);
      // No separate check for a bare modifier here: `parseKeySpec` refuses one, and the reason it
      // gives is the right one. What this block must NOT do is decide that a key is "only a
      // modifier" because it types nothing — `Control+ArrowDown` types nothing either, and it is a
      // perfectly ordinary press that a listbox answers to.
    }
    // A ref in a frame is routed like every other write, or a `b2e12` would press a key in the TOP
    // document — the one place where a ref that names a frame must never be quietly ignored, because
    // the person confirmed one site and the keys would go to another.
    //
    // Without a ref the keys go wherever the FOCUSED element is, which in a frame is inside that
    // frame — and no agent can tell which, so a refless press is the top document's. Guessing the
    // frame would put keys into a document nobody chose.
    const route = ref
      ? await routeFor('page.press', tabId, ref, policy, ctx)
      : await routeForTop('page.press', tabId, policy, ctx);
    const { origin, confirm } = route;
    if (confirm) {
      // A press without a ref goes to the focused element, which the outline may not name at all —
      // so the window says where the keys are going, which is the fact the person needs.
      const where = ref
        ? String(
            (await page(tabId, ctx, { beifahrer: 'describe', ref: route.ref }, route.frame, route.index))
              .description ?? route.ref,
          )
        : 'the focused element';
      // Typed text is shown as the text, and named as typing: "Press text: abc in Field" is a
      // sentence nobody would write, and the person has to read it to know what is about to happen.
      const answer = await askWrite(
        origin,
        'press',
        where,
        text !== undefined ? clipForWindow(text) : key,
        text !== undefined,
      );
      if (!answer.allow)
        fail('denied', `the person declined the press on ${origin} (or did not answer within two minutes)`);
      if (answer.remember) await rememberWrites(origin);
      await stillTheSameOrigin(tabId, origin, 'page.press');
    }
    return (await acted(tabId, policy, ctx, route.frame, () =>
      page(
        tabId,
        ctx,
        {
          beifahrer: 'press',
          ...(ref ? { ref: route.ref } : {}),
          ...(key !== undefined ? { key } : {}),
          ...(text !== undefined ? { text } : {}),
          times,
        },
        route.frame,
        route.index,
      ),
    )) as unknown as Result<'page.press'>;
  },

  async 'page.select'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const ref = refOf(params);
    const values = params.values;
    if (!Array.isArray(values) || values.length === 0)
      return fail('invalid', 'values must be a non-empty array of option values or labels');
    if (values.length > 20) return fail('invalid', 'values has more than 20 entries');
    // An empty string is a legitimate option value — it is how a dropdown says "none of these" —
    // so it is not refused here. Only the length is bounded, because that is what the person reads
    // in the confirm window.
    if (!values.every((v) => typeof v === 'string' && v.length <= 200))
      return fail('invalid', 'every value must be a string of at most 200 characters');
    const add = params.add === true;
    const route = await routeFor('page.select', tabId, ref, policy, ctx);
    if (route.confirm) await confirmWrite(ctx, tabId, route.origin, 'select', route.ref, values.join(', '));
    return (await acted(tabId, policy, ctx, route.frame, () =>
      page(tabId, ctx, { beifahrer: 'select', ref: route.ref, values, add }, route.frame, route.index),
    )) as unknown as Result<'page.select'>;
  },

  async 'page.check'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    const ref = refOf(params);
    if (params.checked !== undefined && typeof params.checked !== 'boolean')
      return fail('invalid', 'checked must be true or false');
    const checked = params.checked !== false;
    const route = await routeFor('page.check', tabId, ref, policy, ctx);
    if (route.confirm) await confirmWrite(ctx, tabId, route.origin, 'check', route.ref, String(checked));
    return (await acted(tabId, policy, ctx, route.frame, () =>
      page(tabId, ctx, { beifahrer: 'check', ref: route.ref, checked }, route.frame, route.index),
    )) as unknown as Result<'page.check'>;
  },

  async 'page.evaluate'(params, policy, ctx) {
    const tabId = tabIdOf(params);
    // `tabId` and `browser` are the call's addressing and are stripped; every other key has to be
    // one the parser knows, so a key the agent invented is refused rather than dropped.
    const request = evaluateRequestOf(params);
    if (typeof request === 'string') return fail('invalid', request);
    // Stated rather than worked around: no WebExtension can run agent-supplied code in a page's own
    // world without injecting a <script> element — which the page's CSP blocks on most sites and
    // the page would see. The isolated world below covers "click that and tell me what happened".
    if (request.world !== 'isolated') {
      return fail(
        'unsupported',
        "Beifahrer will not run a script in the page's own JavaScript world: doing so means injecting a " +
          '<script> element into the page, past its content security policy. Ask for what you need in the ' +
          "isolated world instead — the DOM is there, the page's JavaScript objects are not.",
      );
    }
    const tab = await getTab(tabId);
    // `confirm` is what the person's own switch for SCRIPTS says (ADR 0016): `confirmWrites: false`
    // cannot reach this method, and `confirmScripts: false` cannot reach an ordinary write. Asking
    // is the default, so a site the person said nothing about still opens the window.
    const { origin, confirm } = await gate('page.evaluate', tab.url, policy, ctx);
    if (confirm) await confirmScript(ctx, origin, request.script);
    // Re-read where the tab is and whether the person is still unpaused BEFORE the script runs, and
    // whether or not a window was open. With the window the tab can navigate while they read the
    // code, so the answer was about an origin the script would no longer run in; without it the
    // person answered for THIS origin and the same check says the decision still belongs to the
    // page the script is about to run in. Either way the check happens, not only after a window.
    await stillTheSameOrigin(tabId, origin, 'page.evaluate');
    return (await page(tabId, ctx, {
      beifahrer: 'evaluate',
      script: request.script,
      maxChars: request.maxChars,
    })) as unknown as Result<'page.evaluate'>;
  },

  async 'tabs.open'(params, policy, ctx) {
    if (typeof params.url !== 'string') return fail('invalid', 'url must be a string');
    const decision = decide(policy, 'tabs.open', params.url, accessOf(ctx));
    // Below read the person may be asked, as for a page call; the browser's host grant is not
    // needed to open a tab, so an answer is enough.
    const answer =
      !decision.allow && decision.askable
        ? await askForAccess(
            { label: ctx.session, sessionId: ctx.sessionId },
            decision.origin!,
            decision.need,
          )
        : null;
    if (answer === 'once') ctx.settleAfter = true;
    if (!decision.allow && !answer) {
      return fail(
        'forbidden',
        `opening ${decision.origin ?? params.url} needs level "read" on that site; it is "${decision.have}". ` +
          (decision.askable
            ? 'Ask the person to allow the site first' +
              (ctx.ownTabs
                ? '.'
                : ', or to switch on "Use its own tabs freely" in the Beifahrer options if you are to visit sites on your own.')
            : 'The person blocked it or it is not a web page.'),
        { origin: decision.origin, have: decision.have, need: decision.need },
      );
    }
    const opened = await openTab(params.url, params.active !== false, params.newWindow === true);
    if (ctx.own) claimTab(opened.id, ctx.sessionId);
    const info = toTabInfo(
      { ...opened, url: await committedUrl(opened, params.url) },
      policy,
      await focusedWindowId(),
      accessOf(ctx),
    );
    if (!info) return fail('failed', 'the browser opened no tab');
    return { tab: info };
  },

  ...tabHandlers,
};

/**
 * A page method on a tab that waits for the browser's sign-in dialog would hang until the page
 * loads, which it will not. Say why instead (ADR 0033) — but only to an agent that may read the
 * site that asks, so the host and realm never reach one that may not.
 */
async function refuseWhileSigningIn(
  method: Method,
  params: unknown,
  policy: Policy,
  ctx: CallContext,
): Promise<void> {
  if (!method.startsWith('page.') || method === 'page.authChallenge' || method === 'page.authRespond') return;
  const tabId = (params as { tabId?: unknown } | null)?.tabId;
  if (typeof tabId !== 'number') return;
  const challenge = challengeFor(tabId);
  if (!challenge) return;
  const decision = decide(
    { ...policy, grants: await loadGrants() },
    'page.authChallenge',
    challenge.origin,
    accessOf(ctx),
  );
  if (decision.allow) fail('auth_required', authRequiredMessage(challenge), { origin: challenge.origin });
}

export async function runMethod(method: Method, params: unknown, ctx: CallContext = {}): Promise<unknown> {
  return track(method, params, run, ctx.session);
  async function run(): Promise<unknown> {
    // Before pause and the switch: a switch the person cannot turn on here must not be suggested.
    if (__AMO_LISTED__ && method === 'page.evaluate') return fail('unsupported', NO_CODE_AMO);
    const { policy, paused, features } = await loadSettings();
    // Pause, then the feature switch: before any handler, so none can forget them (features.ts).
    ctx.ownTabs = features.ownTabs === true;
    ctx.own = ctx.ownTabs && (await isOwnCall(method, params, ctx.sessionId));
    const about = (params as { tabId?: unknown } | null)?.tabId;
    if (ctx.own && typeof about === 'number' && !opensOwnTab(method, params)) ctx.ownTabId = about;
    const pre = preflight({ paused, features }, method, ctx.own);
    if (!pre.allow) {
      return fail(
        pre.code,
        preflightMessage(pre, method),
        pre.code === 'feature_disabled' ? { feature: pre.feature } : {},
      );
    }
    ctx.family ??= (await browserInfo()).family;
    await refuseWhileSigningIn(method, params, policy, ctx);
    const handler = handlers[method] as Handler<Method>;
    // The temporary grants join the stored policy here, in the background that owns them.
    const withGrants: Policy = { ...policy, grants: await loadGrants() };
    try {
      return await handler((params ?? {}) as Params<Method>, withGrants, ctx);
    } finally {
      if (ctx.settleAfter) void settle();
    }
  }
}

/**
 * Every method this build implements. Whether one works right now (a grant, a policy level) is
 * answered per call, with a reason — a capability list frozen at hello time went stale the moment
 * the person changed a setting.
 */
/**
 * Methods that rest on an API not every engine has. The hello leaves them out where it is missing,
 * so the agent never sees a tool the browser cannot serve: Safari 27 has neither `tabGroups` nor
 * `sessions`, and still announced all four until this filter existed.
 */
/**
 * A Manifest V2 content script has NO content security policy of its own, so it may compile a string
 * into a function. A Manifest V3 content script SHARES the extension's policy, and that policy
 * cannot be relaxed — Chrome refuses to install an extension whose `extension_pages` CSP names
 * `'unsafe-eval'`. So `page.evaluate` is not something a Manifest V3 build can ever serve
 * (ADR 0012, issue #31).
 *
 * The manifest version is the FILTER because it is available before the first page is opened, which
 * is what keeps `capabilities()` — and therefore `browsers_list` — honest for an agent that has not
 * called anything yet. It is deliberately not the last word: the page agent PROBES `new Function`
 * in the place the script would run and answers `unsupported` itself, because the background cannot
 * measure it (a Manifest V2 extension page forbids eval while a Manifest V2 content script does not).
 */
const NO_CODE_HERE =
  "a Manifest V3 content script shares the extension's content security policy, and that policy " +
  "cannot name 'unsafe-eval' — Chrome refuses to install an extension that tries. Firefox " +
  '(Manifest V2, no content-script CSP) can.';

/** A method this browser cannot serve, and the sentence it refuses with. */
interface Need {
  ok: () => boolean;
  why: () => string;
}

/**
 * The listed AMO build has no way to run a script at all (ADR 0032): Mozilla's add-on policy does not
 * allow code the add-on did not ship, so the page agent of that build does not contain it.
 */
const NO_CODE_AMO =
  'the Firefox Add-ons (AMO) build of Beifahrer does not run scripts in a page: Mozilla does not allow ' +
  'an add-on to run code it did not ship. The signed build from the Beifahrer releases page can.';

const NEEDS: Partial<Record<Method, Need>> = {
  'tabs.group': {
    ok: () => groupApi() !== null,
    why: () => 'this browser has no tab groups (MV3 chrome.tabs.group)',
  },
  'tabs.ungroup': {
    ok: () => groupApi() !== null,
    why: () => 'this browser has no tab groups (MV3 chrome.tabs.group)',
  },
  'sessions.recentlyClosed': {
    ok: () => sessionsApi() !== null,
    why: () => 'this browser has no sessions API',
  },
  'sessions.restoreClosed': {
    ok: () => sessionsApi() !== null,
    why: () => 'this browser has no sessions API',
  },
  'page.evaluate': {
    ok: () => !__AMO_LISTED__ && browser.runtime.getManifest().manifest_version < 3,
    why: () => (__AMO_LISTED__ ? NO_CODE_AMO : NO_CODE_HERE),
  },
};

export function capabilities(): Method[] {
  return (Object.keys(handlers) as Method[]).filter((m) => NEEDS[m]?.ok() ?? true);
}

/**
 * Why this browser cannot serve a method, per method (issue #31). Travels in the handshake, so an
 * agent reads "not allowed" and "cannot" apart before it spends a call — and the bridge quotes this
 * instead of a sentence that would fit one method and mislead about the next.
 */
export function unsupportedReasons(): Partial<Record<Method, string>> {
  const out: Partial<Record<Method, string>> = {};
  for (const [method, need] of Object.entries(NEEDS) as [Method, Need][])
    if (!need.ok()) out[method] = need.why();
  return out;
}

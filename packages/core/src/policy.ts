/**
 * The per-origin policy: what the agent may do on which site.
 *
 * This is the one gate in beifahrer that matters, and the extension enforces it in the browser —
 * never the bridge, because the bridge is the side the agent talks to. Everything here is pure so
 * that the decision can be tested on its own, exhaustively, without a browser.
 *
 * Fail-closed throughout: an origin nobody configured is `none`, a URL that is not http(s) has no
 * origin and therefore no access, and a method this table does not know is refused.
 */

import type { BrowserFamily } from './protocol.ts';
import { registrableDomain } from './download.ts';
import { isRestrictedUrl } from './restricted-hosts.ts';

export type Level = 'none' | 'read' | 'write';

const RANK: Record<Level, number> = { none: 0, read: 1, write: 2 };

export interface OriginRule {
  /**
   * `none` is an explicit block: the person set this site to None, so no temporary grant — not
   * even "all sites" — reaches it, and the agent is not offered a prompt for it either.
   */
  level: Level;
  /**
   * Only meaningful for `write`: when false, writes on this origin skip the confirmation window.
   * Absent means true — asking is the default, not the opt-in.
   */
  confirmWrites?: boolean;
  /**
   * The same promise for `page.evaluate`, kept apart from `confirmWrites` on purpose (ADR 0016).
   * A script can do what every write does and more, so "don't ask me before you change this form"
   * must not cover code the person has never read — and the other way round: a person who works
   * with an agent on one site does not want a window per script either. Absent means true.
   */
  confirmScripts?: boolean;
}

/**
 * A temporary widening the person granted in the browser (ADR 0010): all sites for an hour, one
 * site for one agent session, and so on. Never stored with the policy: grants live in the
 * extension's session storage, so none survives a browser restart.
 */
export interface Grant {
  /** `*` is every http(s) site the person has no explicit rule for; otherwise one origin. */
  scope: '*' | string;
  level: 'read' | 'write';
  /** ms since the epoch. Absent: until the browser closes (or the session ends, see below). */
  until?: number;
  /** Only this agent session (its connection id); the grant ends when that connection closes. */
  sessionId?: string;
  /**
   * Only meaningful for the `*` scope: when false, writes the grant allows skip the confirmation
   * window, the way an explicit rule's `confirmWrites` does. Absent means true — asking is the
   * default, not the opt-in — and it is read only from the grant that is LIVE for the session
   * asking, so another session's quiet grant never quiets this one.
   *
   * Honoured for `*` alone: a grant of one origin is the answer to an on-demand prompt, and an
   * answer to "may this agent write here" is not an answer to "may it write here silently".
   */
  confirmWrites?: boolean;
  /**
   * The "all sites" half of the person's own script switch (ADR 0016), read exactly like
   * `confirmWrites` above: live for the session asking, honoured for `*` alone, absent means
   * asking.
   */
  confirmScripts?: boolean;
}

/** When and for whom a decision is made. Without it, temporary grants do not apply at all. */
export interface AccessContext {
  now: number;
  /** The connection id of the agent session asking, if any. */
  session?: string;
  /**
   * The browser family, which decides whether the page is one the browser closes to every
   * extension (restricted-hosts.ts). Absent means no such list applies.
   */
  family?: BrowserFamily;
  /**
   * The page is in a tab this agent session opened itself, and the person switched "Let the agent
   * use its own tabs freely" on (ADR 0034). The extension sets it from its own record of who opened
   * which tab, never from anything the agent says.
   */
  own?: boolean;
}

export interface Policy {
  /** Keyed by origin as `originOf()` returns it, e.g. `https://example.org`. */
  origins: Record<string, OriginRule>;
  /** Temporary grants, merged in by the extension at decision time. Absent means none. */
  grants?: readonly Grant[];
}

export const EMPTY_POLICY: Policy = { origins: {} };

/**
 * The origin of a URL, or null when the URL has none the policy can talk about.
 *
 * Only http(s) qualifies. `about:`, `chrome://`, `moz-extension://`, `file://` and friends are
 * browser-internal or local; letting a rule reach them would let a page the person never looked
 * at in a browser — a local file, another extension's UI — become readable by name.
 */
export function originOf(url: string | undefined | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.origin;
}

/** Where an origin's level came from, which decides whether its writes are confirmed. */
export type AccessSource = 'none' | 'rule' | 'blocked' | 'restricted' | 'own' | 'wildcard' | 'grant';

export interface Access {
  origin: string | null;
  level: Level;
  source: AccessSource;
}

/** A grant is live when it has not run out and, if tied to a session, that session is asking. */
export function grantLive(grant: Grant, ctx: AccessContext): boolean {
  if (grant.until !== undefined && !(ctx.now < grant.until)) return false;
  if (grant.sessionId !== undefined && grant.sessionId !== ctx.session) return false;
  return true;
}

/**
 * The level the agent has on `url`, and why. Precedence, and every step fails closed:
 *
 *   1. no http(s) origin            → none
 *   2. an explicit `none` rule       → none, whatever is granted (the person blocked this site)
 *   3. an explicit rule              → its level; the "all sites" grant does NOT override it
 *   4. otherwise the agent's own tab → write, or none where a host of the same site is blocked (ADR 0034)
 *   5. otherwise a live `*` grant    → its level
 *   6. a live grant for this origin → raises the level from 3 or 5 (an answered prompt)
 *
 * Without `ctx` no grant applies: a caller that does not say when it asks gets the policy only.
 */
export function accessFor(policy: Policy, url: string | undefined | null, ctx?: AccessContext): Access {
  const origin = originOf(url);
  if (!origin) return { origin, level: 'none', source: 'none' };
  // Before any rule or grant: the browser refuses the host permission here, so a stored level or a
  // live "all sites" grant would promise an access that cannot happen. The rule is kept, not read.
  if (isRestrictedUrl(ctx?.family, url)) return { origin, level: 'none', source: 'restricted' };
  const rule = Object.prototype.hasOwnProperty.call(policy.origins, origin)
    ? policy.origins[origin]
    : undefined;
  if (rule?.level === 'none') return { origin, level: 'none', source: 'blocked' };
  let level: Level = rule?.level ?? 'none';
  let source: AccessSource = rule ? 'rule' : 'none';
  if (!ctx) return { origin, level, source };
  // Only where the person said nothing about the site: a site they set to Read stays at Read in the
  // agent's own tab too, because the tab is the agent's and the account behind the site is not.
  if (!rule && ctx.own === true)
    return blockedSister(policy, origin)
      ? { origin, level: 'none', source: 'blocked' }
      : { origin, level: 'write', source: 'own' };
  const live = (policy.grants ?? []).filter((g) => grantLive(g, ctx));
  if (!rule) {
    for (const g of live) {
      if (g.scope === '*' && RANK[g.level] > RANK[level]) {
        level = g.level;
        source = 'wildcard';
      }
    }
  }
  for (const g of live) {
    if (g.scope === origin && RANK[g.level] > RANK[level]) {
      level = g.level;
      source = 'grant';
    }
  }
  return { origin, level, source };
}

/**
 * Whether the person set another host of the same site to `none`. Only asked for the agent's own tabs:
 * there a host without a rule is open, so blocking `mail.example.com` has to keep `www.example.com`
 * shut too, which shares its sign-in. A wrong guess of `registrableDomain` can only refuse. A host
 * without one (an IP address, `localhost`) is a site of its own, on every port, as cookies see it.
 */
function blockedSister(policy: Policy, origin: string): boolean {
  const siteOf = (url: string): string => {
    const host = new URL(url).hostname.replace(/\.$/, '');
    return registrableDomain(host) ?? host;
  };
  const site = siteOf(origin);
  return Object.entries(policy.origins).some(
    ([other, rule]) => rule.level === 'none' && siteOf(other) === site,
  );
}

export function levelFor(policy: Policy, url: string | undefined | null, ctx?: AccessContext): Level {
  return accessFor(policy, url, ctx).level;
}

export function atLeast(have: Level, need: Level): boolean {
  return RANK[have] >= RANK[need];
}

/**
 * The level each method needs on the origin it touches. `null` means the method touches no page
 * content — listing tabs is always allowed, and redaction (`redactTab`) is what protects the
 * tabs the agent may not see.
 */
export const REQUIRED_LEVEL = {
  'tabs.list': null,
  'tabs.active': null,
  // The QUESTION about another method, answered without calling it (issue #27). `null` like
  // `tabs.list`, because asking is not doing: it reads settings, a permission and the policy, and
  // touches no page. It carries the `tabs` feature, so a paused or switched-off person silences the
  // question too — and the refusal is the honest answer then.
  'access.check': null,
  'page.read': 'read',
  'page.outline': 'read',
  // find + wait read what outline reads (the same element model), so they need the same level.
  'page.find': 'read',
  'page.wait': 'read',
  'page.expect': 'read',
  // `read`, and read on the TAB's site: a network log is about what the page asked for, and the tab
  // is the page. Requests the page made to OTHER origins come back host-and-path, without the query
  // that could carry a token (network.ts) — the same boundary as the frame work, one layer out.
  'page.network': 'read',
  // Code the site serves to every visitor, fetched WITHOUT the person's cookies (sources.ts). `read` on the tab's site, like the request log it is built from.
  'page.sources': 'read',
  'page.screenshot': 'read',
  // A document the page links to, fetched in the tab's own session. `read`, not `write`: it only
  // ever reads, and demanding `write` would push a bank or insurer origin up a level for the one
  // thing that has to stay harmless there.
  'page.download': 'read',
  // The rows of a list read what the outline reads, so `read`. A capture CLICKS, so it is a write;
  // the sister origin it may end up on is checked at `read` as well (ADR 0018).
  'page.rows': 'read',
  'page.capture': 'write',
  'page.fill': 'write',
  // Types a code the person relayed into a field the page marks as a one-time code (ADR 0020). A write
  // like any other: it confirms under `confirmWrites`, and its own feature switch is off by default.
  'page.enterCode': 'write',
  // Decodes a QR code the page shows for the person to scan (ADR 0022). It reads what the page displays, so
  // `read`; its own feature switch is off by default.
  'page.readQr': 'read',
  // The browser's own sign-in dialog for the tab (ADR 0033). Reading that one is waiting, and which
  // host asks, is `read`; answering it hands a credential to a site, so it is a `write`, and it
  // confirms every time (ALWAYS_ASK).
  'page.authChallenge': 'read',
  'page.authRespond': 'write',
  'page.click': 'write',
  // Puts files from the person's upload folder into a file field (ADR 0027). A write like any other: it
  // confirms under `confirmWrites`, and its own feature switch is off by default.
  'page.upload': 'write',
  // All three change the page, so all three are writes: a key can submit a form, an option can
  // change what a form asks for, a checkbox can agree to a term. None of them reads anything the
  // level below `write` would not already have let it read.
  'page.press': 'write',
  'page.select': 'write',
  'page.check': 'write',
  // `write`, because a script can do what a write does and more — never `read`. The level table
  // cannot fully express how far this one reaches, which is why it also has its own feature switch
  // (off by default), always confirms, and is shown to the person as code (ADR 0012).
  'page.evaluate': 'write',
  // Opening a URL needs `read` on the TARGET: otherwise an agent that just read something could
  // carry it off in the query string of a URL the person never allowed.
  // Same level and the same reason as `tabs.open`: a URL the agent supplies must be a site the
  // person allows at `read`, and re-loading or walking back inside the tab's own history reaches
  // nothing they have not already been to.
  'page.navigate': 'read',
  'tabs.open': 'read',
  // Tab and window management. These touch no page content, so the per-site level is not their
  // gate — the person's feature switch is (FEATURE_OF in features.ts). Where one opens a NEW URL the agent
  // supplies (`windows.create` with urls, `sessions.define`), that URL needs `read`, like
  // `tabs.open`, and the handler checks it per URL.
  'tabs.move': null,
  'tabs.pin': null,
  'tabs.close': null,
  'tabs.group': null,
  'tabs.ungroup': null,
  'windows.create': 'read',
  'sessions.save': null,
  'sessions.list': null,
  'sessions.restore': null,
  'sessions.delete': null,
  'sessions.define': 'read',
  'sessions.recentlyClosed': null,
  'sessions.restoreClosed': null,
} as const satisfies Record<string, Level | null>;

export type Method = keyof typeof REQUIRED_LEVEL;

/**
 * Methods that confirm under a switch of their OWN, which `confirmWrites` may not reach.
 *
 * `confirmWrites: false` says "this origin needs no confirmation" — true for a form the person
 * watches the agent fill in. It must not extend to a method whose reach the level table does not
 * describe, because the answer to "you may not ask me again" would then cover code the person
 * never saw (ADR 0012). So `page.evaluate` is answered by `confirmScripts`, a separate field on the
 * same rule, set and unset only by the person: asking is still the default, and every condition
 * ADR 0012 puts around the method is unchanged.
 */
export const ALWAYS_CONFIRM: ReadonlySet<Method> = new Set<Method>(['page.evaluate']);

/**
 * Methods that confirm EVERY time, whatever a rule or a grant says. A password the person hands an
 * agent is not something `confirmWrites: false` ("I watch it fill forms") may be taken to cover
 * (ADR 0033), and unlike a script it has no switch of its own that could be quiet: the answer is a
 * per-call yes, always.
 */
export const ALWAYS_ASK: ReadonlySet<Method> = new Set<Method>(['page.authRespond']);

/**
 * Methods the agent's own tabs do not silence (ADR 0034): what they put into the page comes from the
 * PERSON, not from the web. Files off their disk and a one-time code sent to them are not covered by
 * "browse freely", so there they ask as on any other site.
 */
export const OWN_TAB_ASKS: ReadonlySet<Method> = new Set<Method>(['page.upload', 'page.enterCode']);

/**
 * Which field of a rule or a grant silences `method`. A method outside `ALWAYS_CONFIRM` answers to
 * `confirmWrites`; one inside it to the field named here, which is what keeps the two switches from
 * ever silencing each other.
 */
export function confirmFieldOf(method: Method): 'confirmWrites' | 'confirmScripts' {
  return ALWAYS_CONFIRM.has(method) ? 'confirmScripts' : 'confirmWrites';
}

export function isMethod(value: unknown): value is Method {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REQUIRED_LEVEL, value);
}

export type Decision =
  | { allow: true; confirm: boolean }
  | {
      allow: false;
      origin: string | null;
      have: Level;
      need: Level;
      /**
       * Whether the person may be asked for this origin right now: a web origin they did not
       * block. A browser page, a local file or an explicit `none` is refused without a prompt.
       */
      askable: boolean;
      /** The browser itself closes this page to every extension: nobody can allow it. */
      restricted?: true;
    };

/**
 * May `method` run against a page at `url`?
 *
 * `confirm` is true for every write unless the person switched confirmation off for that origin
 * in an explicit rule — or, for an "all sites" grant they switched off with `confirmWrites: false`,
 * for the writes it allows. `page.evaluate` is in `ALWAYS_CONFIRM`, so it answers to
 * `confirmScripts` on the same rule or grant instead: one switch never silences the other
 * (ADR 0016). A write that only an on-demand prompt's answer allowed always asks: a prompt is
 * one question about one site, never a standing permission.
 */
export function decide(
  policy: Policy,
  method: Method,
  url: string | undefined | null,
  ctx?: AccessContext,
): Decision {
  const need = REQUIRED_LEVEL[method];
  if (need === null) return { allow: true, confirm: false };
  const access = accessFor(policy, url, ctx);
  if (!atLeast(access.level, need)) {
    return {
      allow: false,
      origin: access.origin,
      have: access.level,
      need,
      askable: access.origin !== null && access.source !== 'blocked' && access.source !== 'restricted',
      ...(access.source === 'restricted' ? { restricted: true as const } : {}),
    };
  }
  // A method with a switch of its own confirms unless THAT switch is off, whatever level it needs;
  // every other write confirms unless `confirmWrites` is off.
  if (ALWAYS_ASK.has(method)) return { allow: true, confirm: true };
  const own = ALWAYS_CONFIRM.has(method);
  const quiet = quietFor(access, policy, ctx, method);
  return { allow: true, confirm: (need === 'write' || own) && !quiet };
}

/**
 * Whether the access the decision was made on says `method` needs no asking.
 *
 * One source speaks at a time, and only the source that gave the level may quiet it: an explicit
 * rule for the origin (the person's own setting for that site), or the live "all sites" grant
 * behind a `wildcard` access. An origin a grant of that one origin raised is never quiet — that
 * grant exists because a prompt was answered.
 */
function quietFor(access: Access, policy: Policy, ctx: AccessContext | undefined, method: Method): boolean {
  const field = confirmFieldOf(method);
  if (access.source === 'rule') return policy.origins[access.origin!]?.[field] === false;
  // The switch behind an own tab says "without asking" for writes and scripts alike, and its warning
  // names both (ADR 0034). `ALWAYS_ASK` methods never get here.
  if (access.source === 'own') return !OWN_TAB_ASKS.has(method);
  if (access.source !== 'wildcard' || !ctx) return false;
  // The grant THIS session writes under, not the longest-running one anywhere: a wildcard bound
  // to another session speaks for nobody else, not even to say "no asking".
  return wildcardGrant(policy.grants ?? [], ctx.now, ctx)?.[field] === false;
}

/**
 * The live "all sites" grant, if any, for the toolbar and the popup. A session-bound one counts
 * too (it is live for SOME session); the latest end wins, and one with no end beats any. With a
 * `ctx`, only the grants live for THAT session count.
 */
export function wildcardGrant(grants: readonly Grant[], now: number, ctx?: AccessContext): Grant | null {
  let best: Grant | null = null;
  for (const g of grants) {
    if (g.scope !== '*' || (g.until !== undefined && !(now < g.until))) continue;
    if (ctx && g.sessionId !== undefined && g.sessionId !== ctx.session) continue;
    if (!best || (best.until !== undefined && (g.until === undefined || g.until > best.until))) best = g;
  }
  return best;
}

/** The grants still worth keeping at `now`: run-out ones go, and those of sessions that ended. */
export function pruneGrants(
  grants: readonly Grant[],
  now: number,
  liveSessions?: ReadonlySet<string>,
): Grant[] {
  return grants.filter(
    (g) =>
      (g.until === undefined || now < g.until) &&
      (g.sessionId === undefined || liveSessions === undefined || liveSessions.has(g.sessionId)),
  );
}

/** The earliest end among `grants`, for the clean-up alarm; null when none runs out by time. */
export function nextExpiry(grants: readonly Grant[]): number | null {
  let next: number | null = null;
  for (const g of grants) if (g.until !== undefined && (next === null || g.until < next)) next = g.until;
  return next;
}

/**
 * How long the person has to answer a window (a write's confirmation, an access prompt) before
 * silence counts as no. The bridge's call timeouts are built from it, so a call waiting on the
 * person is not given up on the agent's side first.
 */
export const ASK_TIMEOUT_MS = 120_000;

/** Longest a timed grant may run. Anything longer read back from storage is malformed. */
export const MAX_GRANT_MS = 24 * 60 * 60 * 1000;

/**
 * The person's two "all sites" switches, applied to every live wildcard grant: the popup has one
 * row each, so grants that disagree behind them would be a row that lies. Turning asking back ON
 * removes a stored `false` rather than leaving it, because absent is what asking means and a switch
 * that shows "ask" must not keep a grant quiet.
 */
export function withWildcardQuiet(
  grants: readonly Grant[],
  ask: { confirmWrites: boolean; confirmScripts: boolean },
): Grant[] {
  return grants.map((g) => {
    if (g.scope !== '*') return g;
    const { confirmWrites: _w, confirmScripts: _s, ...rest } = g;
    return {
      ...rest,
      ...(ask.confirmWrites ? {} : { confirmWrites: false }),
      ...(ask.confirmScripts ? {} : { confirmScripts: false }),
    };
  });
}

/**
 * Parse grants read back from session storage. Each malformed or run-out grant is dropped on its
 * own; nothing here can widen access past what a well-formed grant says.
 */
export function parseGrants(raw: unknown, now: number): Grant[] {
  if (!Array.isArray(raw)) return [];
  const out: Grant[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const g = item as Record<string, unknown>;
    const scope = g.scope;
    if (scope !== '*' && (typeof scope !== 'string' || originOf(scope) !== scope)) continue;
    if (g.level !== 'read' && g.level !== 'write') continue;
    const grant: Grant = { scope, level: g.level };
    if (g.until !== undefined) {
      if (typeof g.until !== 'number' || !Number.isFinite(g.until)) continue;
      if (g.until <= now || g.until > now + MAX_GRANT_MS) continue;
      grant.until = g.until;
    }
    if (g.sessionId !== undefined) {
      if (typeof g.sessionId !== 'string' || !g.sessionId) continue;
      grant.sessionId = g.sessionId;
    }
    // `confirmWrites` and `confirmScripts` are kept only when they are exactly `false`, and a value
    // that is not is simply not carried over: the grant then asks, which is where every unknown
    // value belongs. Dropping the whole grant instead would lock the person out of the sites they
    // just allowed — the treatment `parsePolicy` gives the same fields on a rule.
    if (g.confirmWrites === false) grant.confirmWrites = false;
    if (g.confirmScripts === false) grant.confirmScripts = false;
    out.push(grant);
  }
  return out;
}

/**
 * A new policy with `origin` set to `rule`. A `none` rule is kept: it is the person's explicit
 * block, which an "all sites" grant must not reach. `withoutRule` forgets the site instead.
 */
export function withRule(policy: Policy, origin: string, rule: OriginRule): Policy {
  return { origins: { ...policy.origins, [origin]: rule } };
}

/**
 * The per-site half of `withWildcardQuiet`: the person's own switch for one origin.
 *
 * Switching asking back ON removes the stored `false` rather than leaving it, and the OTHER switch
 * is carried over untouched — the two never speak for each other (ADR 0016), so a page that writes
 * one row cannot drop the other.
 */
export function withRuleQuiet(
  rule: OriginRule,
  field: 'confirmWrites' | 'confirmScripts',
  ask: boolean,
): OriginRule {
  const { [field]: _was, ...rest } = rule;
  return ask ? rest : { ...rest, [field]: false };
}

/** A new policy that has no rule for `origin`: back to the default (none, but not blocked). */
export function withoutRule(policy: Policy, origin: string): Policy {
  const origins = { ...policy.origins };
  delete origins[origin];
  return { origins };
}

/**
 * Parse a policy read back from storage. Anything malformed is dropped entry by entry rather than
 * rejected wholesale: a single broken entry must not widen access, and must not wipe the
 * person's other choices either.
 */
export function parsePolicy(raw: unknown): Policy {
  const origins: Record<string, OriginRule> = {};
  const src = (raw as { origins?: unknown } | null)?.origins;
  if (!src || typeof src !== 'object') return { origins };
  for (const [key, value] of Object.entries(src as Record<string, unknown>)) {
    if (originOf(key) !== key) continue;
    const level = (value as { level?: unknown } | null)?.level;
    if (level === 'none') {
      origins[key] = { level };
      continue;
    }
    if (level !== 'read' && level !== 'write') continue;
    // Absent is what asking means, so a stored `false` is carried over and anything else is not
    // (ADR 0013 for `confirmWrites`, ADR 0016 for `confirmScripts`).
    const rule = (value as { confirmWrites?: unknown; confirmScripts?: unknown }) ?? {};
    origins[key] =
      rule.confirmWrites === false || rule.confirmScripts === false
        ? {
            level,
            ...(rule.confirmWrites === false ? { confirmWrites: false as const } : {}),
            ...(rule.confirmScripts === false ? { confirmScripts: false as const } : {}),
          }
        : { level };
  }
  return { origins };
}

/** What the extension holds of the browser's host access beyond the stored policy's own sites. */
export interface HeldHosts {
  /** The "all sites" patterns were requested for a grant. */
  wildcard: boolean;
  /** Origins opened up for a prompt's answer ("Allow once", "For this session"). */
  origins: readonly string[];
}

/**
 * Which of the held host grants to give back to the browser now, so that no host access outlives
 * the grant it was requested for. A site the stored policy allows keeps its access, and so does a
 * site whose browser pattern (`patternOf`, per host) is still needed by another origin.
 * `grants` must already be pruned of ended sessions (`pruneGrants`).
 *
 * The wildcard is held back while ANY site is `needed`, not only its own origins: measured in
 * Chromium (154.0.8037.0, Playwright's build, 2026-09-25), removing WILDCARD_PATTERNS (settings.ts)
 * does not remove those two patterns by identity, it removes every held pattern they cover —
 * including a site's own, separately-requested pattern, granted before the wildcard ever existed.
 * Firefox removes exactly the listed patterns (already established when ADR 0010 was written), so
 * this only bites Chromium.
 * `decide` (the actual gate) already stops honouring an ended wildcard the moment it ends, with or
 * without this; what this avoids is silently taking the browser's own host permission for a site
 * the policy still allows down with it. The trade a held wildcard makes instead: the raw browser
 * permission for "all sites" can outlive the grant a little longer than the popup's timer
 * suggests, until the last site that needs it stops needing it (a policy change re-checks this,
 * grants.ts).
 *
 * `keepWildcard` is the person's "own tabs" switch (ADR 0034): the agent may open any site there, so
 * the "all sites" patterns are needed for as long as it is on, grant or no grant.
 */
export function hostsToRelease(
  held: HeldHosts,
  policy: Policy,
  grants: readonly Grant[],
  now: number,
  patternOf: (origin: string) => string,
  keepWildcard = false,
): HeldHosts {
  const live = pruneGrants(grants, now);
  const needed = new Set<string>();
  for (const [origin, rule] of Object.entries(policy.origins))
    if (rule.level !== 'none') needed.add(patternOf(origin));
  for (const g of live) if (g.scope !== '*') needed.add(patternOf(g.scope));
  return {
    wildcard: held.wildcard && !keepWildcard && wildcardGrant(live, now) === null && needed.size === 0,
    origins: held.origins.filter((o) => !needed.has(patternOf(o))),
  };
}

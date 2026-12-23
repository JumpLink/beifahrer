/**
 * The two browser-wide gates in front of the per-site policy: the PAUSE switch and the FEATURE
 * allowlist. Both are set by the person in the browser (popup, options, the in-page Stop button,
 * a keyboard shortcut) and enforced in the extension, like the policy (ADR 0005).
 *
 * The order of every check, and `preflight` below is the first half of it:
 *
 *   1. paused?            → `paused`, whatever the method (listing tabs too)
 *   2. feature switched off → `feature_disabled`, naming the feature
 *   3. the per-site level  (policy.ts `decide`)
 *   4. the browser's host grant
 *   5. the confirmation window, for writes
 *
 * Fail-closed like the policy: a method with no feature is refused, a stored switch that is not a
 * literal boolean is off, and storage that is not an object at all switches everything off.
 */

import type { Method } from './policy.ts';

/** One switch per capability. */
export const FEATURES = [
  'tabs',
  'read',
  'outline',
  'screenshot',
  'download',
  'captureSaves',
  'network',
  'fill',
  'oneTimeCodes',
  'qrCodes',
  'httpAuth',
  'click',
  'upload',
  'script',
  'open',
  'ownTabs',
  'manageTabs',
  'sessions',
] as const;

export type Feature = (typeof FEATURES)[number];

export type Features = Record<Feature, boolean>;

/**
 * What the person sees next to each switch, and what an error names. `label` is short enough for
 * the popup; `detail` says which tools it covers.
 */
export const FEATURE_INFO: Record<Feature, { label: string; detail: string }> = {
  tabs: { label: 'See open tabs', detail: 'tabs_list, tab_active — sites below Read show their host only' },
  read: { label: 'Read page text', detail: 'page_read' },
  outline: {
    label: 'Outline pages',
    detail: 'page_outline, page_find, page_wait, page_expect — links, buttons, fields',
  },
  download: { label: 'Download documents', detail: 'page_download — a file the page links to' },
  captureSaves: {
    label: 'Take hidden downloads',
    detail:
      'page_capture — when the click makes the page save a file itself, the agent takes it and the ' +
      "browser's own copy is removed. The browser grants this separately; it covers every download, " +
      'though only one made while a capture is running on the site is touched (ADR 0019)',
  },
  network: {
    label: 'See what a page requests',
    detail:
      'page_network, page_sources — what the tab asked for and what came back, without query strings, and the scripts it loaded. The browser ' +
      'grants this separately, and the grant is what a request log is: your browsing, in a list',
  },
  screenshot: {
    label: 'Take screenshots',
    detail: 'page_screenshot — of the visible tab only; Chromium also needs the all-sites grant below',
  },
  fill: {
    label: 'Fill in forms',
    detail:
      'page_fill, page_press, page_select, page_check — text into a field, keys into a form, a ' +
      'dropdown option, a checkbox. Still needs Read + edit on the site, and a key can submit a form',
  },
  oneTimeCodes: {
    label: 'Enter one-time codes you send',
    detail:
      'page_enter_code — types the code YOU sent through the messenger into the one-time-code field of a ' +
      'login page. Never a password or PIN field; the code stays out of every log (ADR 0020)',
  },
  qrCodes: {
    label: 'Read a login QR code for you',
    detail:
      'recipes only — decodes the QR code image a login page shows and hands its content to YOU through the ' +
      'messenger, so you can scan it. Never logged, never kept (ADR 0022)',
  },
  httpAuth: {
    label: 'Answer browser login dialogs',
    detail:
      "page_auth_status, page_auth_respond — sees the browser's own sign-in dialog (HTTP Basic or Digest) " +
      'and can cancel it. Signing in with a name and password YOU hand over is confirmed every time; the ' +
      'password stays out of every log (ADR 0033)',
  },
  click: { label: 'Click', detail: 'page_click — still needs Read + edit on the site' },
  upload: {
    label: 'Upload files',
    detail:
      'page_upload — puts files from the upload folder you set into a file field of the page. Needs ' +
      'Read + edit on the site and the folder setting; you see the file names before it happens (ADR 0027)',
  },
  script: {
    label: 'Run scripts',
    detail:
      'page_evaluate — the agent runs its own code in the page. Needs Read + edit on the site, and you see every script before it runs',
  },
  open: {
    label: 'Point the browser at a URL',
    detail: 'tab_open, page_navigate — opening a tab, following a link by URL, back/forward/reload',
  },
  ownTabs: {
    label: 'Use its own tabs freely',
    detail:
      'In a tab the agent opened itself it may visit any site, read, fill in and click without asking, ' +
      'signed in as you. Sites you set a level for keep it, and your own tabs are not touched (ADR 0034)',
  },
  manageTabs: {
    label: 'Manage tabs and windows',
    detail: 'tabs_move, tabs_pin, tabs_close, tabs_group, tabs_ungroup, window_create',
  },
  sessions: {
    label: 'Saved sessions',
    detail: 'sessions_save/list/restore/delete/define, recently closed windows',
  },
};

/**
 * Reading and ordinary page work on; the per-site level still decides where. Writes are on here
 * because each one still needs `write` on its site and, by default, the person's confirmation.
 * Screenshots, downloads, tab management and sessions are off: each reaches beyond reading the
 * one page in front of the person — a download turns a link into an authenticated request, and
 * that is a thing to switch on deliberately.
 */
export const DEFAULT_FEATURES: Features = {
  tabs: true,
  read: true,
  outline: true,
  screenshot: false,
  download: false,
  // Off: it cancels and deletes a file the browser was about to hand to the person, and the `downloads`
  // permission it needs is asked for in the same click as the switch (ADR 0019).
  captureSaves: false,
  // Off by default, and the one switch whose DEFAULT is the honest answer: a request log is a
  // browsing history with timestamps, and `webRequest` cannot be narrowed to one site. The person
  // grants it in the same click that switches it on, and taking it away in the browser switches the
  // feature off with it.
  network: false,
  fill: true,
  // Off: the second factor is the person's act, and typing a code the person relayed is a decision they
  // make once, per browser, behind a warning (ADR 0020).
  oneTimeCodes: false,
  // Off: the content of a login QR code is a session challenge. Decoding it so the person can scan it is
  // a decision they make once, per browser, behind a warning (ADR 0022).
  qrCodes: false,
  // A browser sign-in dialog holds a password; answering it for the person is switched on deliberately.
  httpAuth: false,
  click: true,
  // Off, like downloads: it hands a file from the person's disk to a site, which is a decision made
  // once per browser (ADR 0027).
  upload: false,
  // Off, with screenshots, downloads, tab management and sessions: every capability that reaches
  // past "act on the one page in front of the person" — and this one more than any of them. Running
  // the agent's own code in a tab is switched on deliberately, per browser, and every run asks
  // (ADR 0012).
  script: false,
  open: true,
  // Off: it is a standing yes to every site the person set no level for, in their signed-in browser.
  ownTabs: false,
  manageTabs: false,
  sessions: false,
};

/**
 * The one feature each method belongs to. `satisfies Record<Method, Feature>` makes a new method
 * without a feature a type error; `featureOf` refuses one that slipped past the type system.
 */
export const FEATURE_OF = {
  'tabs.list': 'tabs',
  'tabs.active': 'tabs',
  // Asking what would be allowed is part of looking: without it an agent cannot find out that a
  // switch is off before it spends a call on the refusal (issue #27). It refuses while paused with
  // everything else — a question is still a request.
  'access.check': 'tabs',
  'page.read': 'read',
  'page.outline': 'outline',
  // find + wait see the same element model outline shows, so the same switch covers them.
  'page.find': 'outline',
  'page.wait': 'outline',
  // An assertion is a question about the same elements in the same documents — one switch, and
  // switching "Outline pages" off has to take the questions with it, or an agent could still learn
  // what a page is made of out of yes/no answers.
  'page.expect': 'outline',
  'page.screenshot': 'screenshot',
  'page.download': 'download',
  'page.rows': 'outline',
  // A capture is a click AND a download, so it answers to both switches (handlers.ts checks the
  // second); the one named here is the one a refusal names.
  'page.capture': 'download',
  // Rides on the request-log switch: the script list comes from the same `webRequest` grant, and a
  // second switch would ask the person for the same permission twice.
  'page.network': 'network',
  'page.sources': 'network',
  'page.fill': 'fill',
  'page.enterCode': 'oneTimeCodes',
  'page.readQr': 'qrCodes',
  'page.authChallenge': 'httpAuth',
  'page.authRespond': 'httpAuth',
  // press, select and check ride on `fill`, not on switches of their own. They are the same act —
  // putting a value into a form control — and a page agent needs all four to get through one form.
  // The reason is consent, not tidiness: a person who switches OFF "Fill fields" means "do not type
  // into my pages", and a key press that types would have to be switched off separately to mean the
  // same thing. `page.click` keeps its own switch, because clicking is not filling.
  'page.press': 'fill',
  'page.select': 'fill',
  'page.check': 'fill',
  'page.click': 'click',
  'page.upload': 'upload',
  'page.evaluate': 'script',
  // Navigation rides on the same switch as opening a tab: both are the agent pointing the
  // browser at a URL, and both are bounded by `read` on the site named. One switch, because
  // "may the agent send the browser somewhere" is one decision, not two.
  'page.navigate': 'open',
  'tabs.open': 'open',
  'tabs.move': 'manageTabs',
  'tabs.pin': 'manageTabs',
  'tabs.close': 'manageTabs',
  'tabs.group': 'manageTabs',
  'tabs.ungroup': 'manageTabs',
  'windows.create': 'manageTabs',
  'sessions.save': 'sessions',
  'sessions.list': 'sessions',
  'sessions.restore': 'sessions',
  'sessions.delete': 'sessions',
  'sessions.define': 'sessions',
  'sessions.recentlyClosed': 'sessions',
  'sessions.restoreClosed': 'sessions',
} as const satisfies Record<Method, Feature>;

/**
 * A method that does two things answers to a second switch as well. A capture clicks AND downloads:
 * with "Click" off the person said "do not press buttons on my pages", and a capture is a button
 * press whatever it fetches afterwards.
 */
export const ALSO_NEEDS: Partial<Record<Method, Feature>> = {
  'page.capture': 'click',
};

export function featureOf(method: string): Feature | null {
  if (!Object.prototype.hasOwnProperty.call(FEATURE_OF, method)) return null;
  return FEATURE_OF[method as Method];
}

/**
 * What an agent may do to a tab it opened itself without the switch that covers the PERSON's tabs
 * (ADR 0034). Closing only: an agent that opens tabs has to be able to clean up after itself.
 */
const OWN_TAB_METHODS: ReadonlySet<string> = new Set<Method>(['tabs.close']);

/** The switch a call answers to; `own` when every tab it names is one the agent opened itself. */
export function featureFor(method: string, own = false): Feature | null {
  return own && OWN_TAB_METHODS.has(method) ? 'ownTabs' : featureOf(method);
}

export interface Gates {
  paused: boolean;
  features: Features;
}

export type Preflight =
  | { allow: true; feature: Feature }
  | { allow: false; code: 'paused' }
  | { allow: false; code: 'feature_disabled'; feature: Feature | null };

/** Steps 1 and 2 of the check order. The per-site level, grant and confirmation follow in the handler. */
export function preflight(gates: Gates, method: string, own = false): Preflight {
  if (gates.paused !== false) return { allow: false, code: 'paused' };
  const feature = featureFor(method, own);
  if (feature === null) return { allow: false, code: 'feature_disabled', feature: null };
  if (gates.features[feature] !== true) return { allow: false, code: 'feature_disabled', feature };
  const also = ALSO_NEEDS[method as Method];
  if (also && gates.features[also] !== true) return { allow: false, code: 'feature_disabled', feature: also };
  return { allow: true, feature };
}

/** The message the agent gets for a refused preflight: what happened and whom to ask. */
export function preflightMessage(refusal: Exclude<Preflight, { allow: true }>, method: string): string {
  if (refusal.code === 'paused')
    return 'the person paused Beifahrer in the browser — ask them to resume. Nothing the agent asks is served while it is paused.';
  if (refusal.feature === null) return `${method} belongs to no Beifahrer feature, so it is refused`;
  return (
    `${method} needs the feature "${FEATURE_INFO[refusal.feature].label}", which the person switched off in Beifahrer. ` +
    'Ask them to switch it on in the Beifahrer toolbar popup or options — it is their decision.'
  );
}

/**
 * Parse the stored switches. `legacy` is PR #8's `grants` object: its one switch, `manageTabs`,
 * covered tab management AND sessions, so a person who turned it on keeps both on until they set
 * either one here.
 */
export function parseFeatures(raw: unknown, legacy?: unknown): Features {
  const legacyOn = (legacy as { manageTabs?: unknown } | null)?.manageTabs === true;
  const fallback: Features = legacyOn
    ? { ...DEFAULT_FEATURES, manageTabs: true, sessions: true }
    : { ...DEFAULT_FEATURES };
  if (raw === undefined || raw === null) return fallback;
  const out = {} as Features;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    for (const f of FEATURES) out[f] = false;
    return out;
  }
  const src = raw as Record<string, unknown>;
  for (const f of FEATURES) {
    if (!Object.prototype.hasOwnProperty.call(src, f)) out[f] = fallback[f];
    else out[f] = src[f] === true;
  }
  return out;
}

/**
 * The stored pause switch. Never set means running; a stored value that is not a boolean means
 * paused — a broken kill switch must fail towards stopped.
 */
export function parsePaused(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  return raw !== false;
}

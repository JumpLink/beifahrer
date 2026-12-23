import { browser } from '@wxt-dev/browser';
import {
  AUTOSAVE_PREFIX,
  FEATURES,
  FEATURE_OF,
  MAX_NAME,
  hostOf,
  sessionNameIssue,
  upsertSession,
  withRule,
  withRuleQuiet,
  withoutRule,
  isRestrictedUrl,
  type BrowserFamily,
  type Level,
  type Method,
  type SavedSession,
  type SessionNameIssue,
} from '@beifahrer/core';
import type { Adw, Gtk } from '@gjsify/adwaita-web';
import type { Status } from '../../src/bridge-client.ts';
import { featureLabel, plural, t, uiLanguage, type MessageKey } from '../../src/i18n.ts';
import { toggleShortcut } from '../../src/shortcut.ts';
import {
  capture,
  loadSessions,
  restoreSession,
  sessionsApi,
  updateSessions,
} from '../../src/sessions-store.ts';
import { WILDCARD_PATTERNS, loadSettings, originPattern, saveSettings } from '../../src/settings.ts';
import { renderBanner } from '../../src/ui/banner.ts';
import { siteUrl } from '../../src/ui/site-links.ts';
import {
  hoverText,
  loadActivity,
  markEmpty,
  onToggle,
  prefixIcon,
  renderActivity,
  renderFeatures,
  setFeature,
  setQuietly,
} from '../../src/ui/features.ts';
import { setupHistory } from '../../src/ui/history.ts';
import { scriptQuietControl } from '../../src/ui/script-quiet.ts';
import { Diagram, diagramOf } from '../../src/ui/diagram.ts';
import { browserInfo } from '../../src/browser-info.ts';
import { infoButton } from '../../src/ui/info.ts';
import { BANNERS, stateOf, STATE_WORDS, type UiState } from '../../src/ui/status.ts';
import { optionList } from '../../src/ui/option-list.ts';
import { showToast } from '../../src/ui/toast.ts';
import { reportPageScheme } from '../../src/scheme.ts';
import { probeSupport, savesPermissionSupported } from '../../src/saves.ts';

// Reports this page's own, always-current colour scheme to the background (scheme.ts): a fresh
// page never goes stale the way Safari's long-lived background page can.
reportPageScheme();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ALL = { origins: ['<all_urls>'] };
/**
 * A request log cannot be narrowed to one site, which is why this one is the person's own grant.
 * The literal tuple rather than `string[]`: the ambient `Permissions` type is a union of the names
 * a browser knows, and a widened `string[]` is not assignable to it — which is the type system
 * reminding us that the name has to be one the manifest really declares.
 */
const NETWORK = { permissions: ['webRequest'] as ['webRequest'] };
/** The same kind of grant as `NETWORK`: every download of the browser, not one site's (ADR 0019). */
const DOWNLOADS = { permissions: ['downloads'] as ['downloads'] };
/**
 * Answering the browser's sign-in dialog: `webRequest` plus the permission that lets an extension
 * supply credentials, which Chromium MV3 calls `webRequestAuthProvider` and Firefox MV2
 * `webRequestBlocking` (manifest.ts). One cast, where the name is chosen: the ambient type only
 * knows the names of one engine.
 */
const authPermissions = (names: string[]) => ({ permissions: names }) as unknown as typeof NETWORK;
const authName = () =>
  browser.runtime.getManifest().manifest_version >= 3 ? 'webRequestAuthProvider' : 'webRequestBlocking';
const httpAuthPermission = () => authPermissions(['webRequest', authName()]);
const toast = (text: string, options: { buttonLabel?: string; onAction?: () => void } = {}) =>
  showToast(text, { timeout: 4, ...options });

/**
 * Requests `<all_urls>` and tells an honest refusal apart from a silent one with `contains`,
 * the ground truth. A WebKit bug (bugs.webkit.org/288641, fixed in commit 4fd2be2) let `request`
 * resolve `true` with no prompt at all, because an `<all_urls>` pattern trivially matches the
 * extension's own origin and WebKit's permission check short-circuited to "already granted" —
 * exactly the "the button did nothing" the person sees. `refused` is the browser answering `false`
 * (a dialog ran, the person said no, or the browser plainly cannot grant it); `silent` is `request`
 * claiming success while `contains` still says no, which only the browser's own site settings can
 * fix from here.
 */
type AllUrlsOutcome = 'granted' | 'refused' | 'silent';

async function requestAllUrls(): Promise<AllUrlsOutcome> {
  const granted = await browser.permissions.request(ALL);
  if (!granted) return 'refused';
  return (await browser.permissions.contains(ALL)) ? 'granted' : 'silent';
}

const status = async () => (await browser.runtime.sendMessage({ type: 'status' })) as Status | undefined;

// --- state: header word and banner ----------------------------------------------------------

let state: UiState = 'unpaired';
let browserName = '';
let family: BrowserFamily | undefined;

// The artwork has its own `#pause` node, so the pause switch is `#pause-row`, never `#pause`.
// "Pair" here is the token row on this very page; "resume" clears the pause.
const diagram = new Diagram($('diagram-host'), (action) => {
  if (action === 'resume') void saveSettings({ paused: false }).then(() => renderState());
  else {
    const token = $<Adw.PasswordEntryRow>('token');
    token.scrollIntoView({ block: 'center' });
    token.focus();
  }
});

async function renderState(): Promise<void> {
  const [current, activity, { paused }] = await Promise.all([status(), loadActivity(), loadSettings()]);
  state = stateOf(current?.state, paused, activity);
  $('state').textContent = t(STATE_WORDS[state]);
  const icon = $<HTMLImageElement>('hero-icon');
  // Always the colour app icon (ADR 0025 § 9a), as in the popup; only the animation follows the state.
  icon.classList.toggle('working', state === 'working');
  setQuietly($<Adw.SwitchRow>('pause-row'), paused);
  diagram.set(diagramOf(current, paused, browserName));

  // The shared banner (src/ui/banner.ts). This page is where the token and the versions are, so the
  // only fix it can offer here is the one the pause needs.
  renderBanner($<Adw.Banner>('banner'), state, (fix) => fix === 'resume' || fix === 'app');
  renderActivity($<Adw.PreferencesGroup>('activity'), activity.log);
  markEmpty($<Adw.PreferencesGroup>('activity'), activity.log.length === 0 ? t('activity_empty') : null);
}

async function setupPause(): Promise<void> {
  const pause = $<Adw.SwitchRow>('pause-row');
  // The shortcut is the person's to change (browser settings), so show the one they have,
  // formatted for this platform (mac: glyphs; see shortcut.ts).
  const shortcut = await toggleShortcut();
  pause.setAttribute('subtitle', shortcut ? t('pause_shortcut', shortcut) : t('pause_shortcut_unset'));
  onToggle(pause, async (paused) => {
    await saveSettings({ paused });
    await renderState();
  });
  $('banner').addEventListener('button-clicked', async () => {
    if (BANNERS[state]?.fix === 'app') return void browser.tabs.create({ url: siteUrl(uiLanguage()) });
    if (state !== 'paused') return;
    await saveSettings({ paused: false });
    await renderState();
  });
}

// --- sites ---------------------------------------------------------------------------------

// `none` is a block that "all sites" does not reach (ADR 0010); Remove forgets the site.
const SITE_CHOICES: [value: string, label: MessageKey][] = [
  ['read', 'level_read'],
  ['write', 'site_level_write_ask'],
  ['write-silent', 'site_level_write_silent'],
  ['none', 'site_level_block'],
  ['remove', 'site_level_remove'],
];

async function renderSites(): Promise<void> {
  const { policy, features } = await loadSettings();
  const group = $<Adw.PreferencesGroup>('sites');
  for (const old of group.querySelectorAll('adw-combo-row, [data-script-quiet], [data-restricted]'))
    old.remove();
  const entries = Object.entries(policy.origins).sort(([a], [b]) => a.localeCompare(b));
  markEmpty(group, entries.length === 0 ? t('sites_empty') : null);
  for (const [origin, rule] of entries) {
    // The browser closes this site to every extension, so its stored level is ignored: no level
    // to pick, only the reason and a way to forget the rule.
    if (isRestrictedUrl(family, `${origin}/`)) {
      const closed = document.createElement('adw-action-row') as Adw.ActionRow;
      closed.setAttribute('data-restricted', origin);
      closed.setAttribute('title', origin);
      closed.setAttribute('subtitle', t('site_restricted'));
      closed.append(
        button(t('site_level_remove'), async () => {
          const current = await loadSettings();
          await saveSettings({ policy: withoutRule(current.policy, origin) });
          await renderSites();
        }),
      );
      group.addRow(closed);
      continue;
    }
    const row = document.createElement('adw-combo-row') as Adw.ComboRow;
    row.setAttribute('title', origin);
    row.model = optionList(SITE_CHOICES.map(([value, label]) => ({ value, label: t(label) })));
    group.addRow(row);
    row.selectedValue =
      rule.level === 'write' ? (rule.confirmWrites === false ? 'write-silent' : 'write') : rule.level;
    // `notify::selected` fires for the person's pick only, never for the line above.
    row.addEventListener('notify::selected', async () => {
      const v = row.selectedValue;
      if (v === 'none' || v === 'remove')
        await browser.permissions.remove({ origins: [originPattern(origin)] }).catch(() => false);
      const current = await loadSettings();
      if (v === 'remove') {
        await saveSettings({ policy: withoutRule(current.policy, origin) });
        return renderSites();
      }
      const level: Level = v === 'write-silent' ? 'write' : (v as Level);
      // The script switch is carried over: this row is about the level and about writes, and
      // writing it must not answer a question nobody asked.
      await saveSettings({
        policy: withRule(
          current.policy,
          origin,
          level === 'write'
            ? withRuleQuiet(
                {
                  level,
                  ...(current.policy.origins[origin]?.confirmScripts === false
                    ? { confirmScripts: false as const }
                    : {}),
                },
                'confirmWrites',
                v !== 'write-silent',
              )
            : { level },
        ),
      });
      await renderSites();
    });
    // The same switch and the same warning the popup has (ADR 0016): a site rule is editable in
    // both places, and a warning that only exists in one of them is a warning that can be avoided.
    const scripts = document.createElement('adw-switch-row') as Adw.SwitchRow;
    const warning = document.createElement('adw-action-row') as Adw.ActionRow;
    const note = document.createElement('adw-action-row') as Adw.ActionRow;
    for (const el of [scripts, warning, note]) {
      el.setAttribute('data-script-quiet', origin);
      group.addRow(el);
    }
    note.append(prefixIcon('dialog-warning-symbolic'));
    const control = scriptQuietControl({
      row: scripts,
      note,
      warning,
      scope: 'site',
      save: async (quiet) => {
        const current = await loadSettings();
        await saveSettings({
          policy: withRule(
            current.policy,
            origin,
            withRuleQuiet(
              { ...(current.policy.origins[origin] ?? { level: 'write' }), level: 'write' },
              'confirmScripts',
              !quiet,
            ),
          ),
        });
        await renderSites();
      },
    });
    scripts.setAttribute('subtitle', origin);
    control.setVisible(rule.level === 'write' && features.script === true && !__AMO_LISTED__);
    control.render(rule.confirmScripts === false);
  }
}

// --- features, screenshots included -------------------------------------------------------

/**
 * Screenshots are ONE decision for the person, though they take two things: the feature switch,
 * and the browser's access to all sites (Chromium's `captureVisibleTab` wants `<all_urls>`, and
 * Firefox does not even define it without). So the switch asks the browser in the same click,
 * and stays off when the browser says no.
 */
async function setScreenshots(row: Adw.SwitchRow, on: boolean): Promise<void> {
  // permissions.request must be the FIRST await after the click (Firefox's user gesture); the
  // row notifies synchronously inside its own click handler, so the gesture is still live.
  if (on) {
    const outcome = await requestAllUrls();
    if (outcome !== 'granted') {
      setQuietly(row, false);
      toast(t(outcome === 'silent' ? 'screenshots_safari_setting' : 'screenshots_denied'));
      return;
    }
  } else {
    await browser.permissions.remove(ALL).catch(() => false);
  }
  await setFeature('screenshot', on);
  await renderShotsWarning();
}

/** Shown only when the two diverge: the feature is on, but the grant was taken back in the browser. */
async function renderShotsWarning(): Promise<void> {
  const { features } = await loadSettings();
  const granted = await browser.permissions.contains(ALL);
  $('shots-warning').hidden = !features.screenshot || granted;
}

/**
 * The agent's own tabs (ADR 0034): a standing yes to every site without a level, so the click on the
 * switch writes nothing. The switch goes back, the warning says what it means, and only "Allow
 * anyway" asks the browser for all sites and stores it, the way scripts without asking do (ADR 0016).
 */
async function setOwnTabs(row: Adw.SwitchRow, on: boolean): Promise<void> {
  if (on) {
    setQuietly(row, false);
    $('own-warning').hidden = false;
    return;
  }
  $('own-warning').hidden = true;
  // The background gives the browser's access back, unless a site or a grant still needs it.
  await setFeature('ownTabs', false);
  await renderOwnTabs();
}

function setupOwnTabs(): void {
  $('own-cancel').addEventListener('click', () => ($('own-warning').hidden = true));
  $('own-allow').addEventListener('click', async () => {
    // permissions.request must be the FIRST await after the click (Firefox's user gesture).
    const granted = await browser.permissions.request({ origins: WILDCARD_PATTERNS });
    $('own-warning').hidden = true;
    if (!granted) return toast(t('access_denied'));
    await setFeature('ownTabs', true);
    await renderOwnTabs();
  });
  $('own-grant').addEventListener('click', async () => {
    if (await browser.permissions.request({ origins: WILDCARD_PATTERNS })) await renderOwnTabs();
    else toast(t('access_denied'));
  });
}

/**
 * The missing-access row, as with screenshots. Safari grants access per site only (popup's "all
 * sites" is hidden there for the same reason), so it does not offer the switch.
 */
async function renderOwnTabs(): Promise<void> {
  const row = document.querySelector<HTMLElement>('[data-feature="ownTabs"]');
  if (row) row.hidden = family === 'safari';
  const { features } = await loadSettings();
  const granted = await browser.permissions.contains({ origins: WILDCARD_PATTERNS });
  $('own-missing').hidden = !features.ownTabs || granted;
}

/**
 * Seeing what a page requests is ONE decision for the person, though it takes two things: the
 * feature switch and the browser's `webRequest` grant. Unlike the hosts, that permission cannot be
 * narrowed to a site — it is every request this browser makes — so the switch asks in the same click
 * and stays off when the browser says no. A release build keeps the permission OPTIONAL, so this
 * grant is the only way to get it.
 */
async function setNetwork(row: Adw.SwitchRow, on: boolean): Promise<void> {
  // permissions.request must be the FIRST await after the click (Firefox's user gesture); the row
  // notifies synchronously inside its own click handler, so the gesture is still live.
  if (on) {
    const granted = await browser.permissions.request(NETWORK);
    if (!granted) {
      setQuietly(row, false);
      toast(t('network_denied'));
      return;
    }
  } else {
    await browser.permissions.remove(NETWORK).catch(() => false);
  }
  await setFeature('network', on);
  await renderNetWarning();
}

/** Shown only when the two diverge, as with screenshots: the switch is on, the grant is not. */
async function renderNetWarning(): Promise<void> {
  const { features } = await loadSettings();
  const granted = await browser.permissions.contains(NETWORK);
  $('net-warning').hidden = !features.network || granted;
}

/**
 * One decision again: the switch and the browser's grant, asked in the same click. Where the browser
 * does not know the permission (Safari) the row is hidden and a programmatic toggle stays off.
 */
async function setHttpAuth(row: Adw.SwitchRow, on: boolean): Promise<void> {
  if (on && !(await httpAuthSupported())) {
    setQuietly(row, false);
    toast(t('httpauth_unsupported'));
    return;
  }
  // permissions.request must be the FIRST await after the click (Firefox's user gesture).
  if (on) {
    if (!(await browser.permissions.request(httpAuthPermission()))) {
      setQuietly(row, false);
      toast(t('httpauth_denied'));
      return;
    }
  } else {
    // webRequest itself stays: the request log may still need it.
    await browser.permissions.remove(authPermissions([authName()])).catch(() => false);
  }
  await setFeature('httpAuth', on);
}

async function httpAuthSupported(): Promise<boolean> {
  return probeSupport(() => browser.permissions.contains(httpAuthPermission()));
}

async function renderHttpAuthSupport(): Promise<void> {
  const row = document.querySelector<HTMLElement>('[data-feature="httpAuth"]');
  if (row) row.hidden = !(await httpAuthSupported());
}

/**
 * Taking a save the page starts out of sight is ONE decision, like requests: the switch and the
 * browser's `downloads` grant, asked in the same click and kept off when the browser says no.
 */
async function setCaptureSaves(row: Adw.SwitchRow, on: boolean): Promise<void> {
  // Fail closed: a browser whose `permissions` API refuses the name `downloads` outright (Safari,
  // WebKit's supportedPermissions() has no such entry — see `savesPermissionSupported`) must never
  // end up with the switch on. The row is hidden by `renderSavesWarning` before this can be
  // reached by a click, but a programmatic toggle is guarded the same way.
  if (on && !(await savesPermissionSupported())) {
    setQuietly(row, false);
    return;
  }
  // permissions.request must be the FIRST await after the click (Firefox's user gesture).
  if (on) {
    const granted = await browser.permissions.request(DOWNLOADS);
    if (!granted) {
      setQuietly(row, false);
      toast(t('saves_denied'));
      return;
    }
  } else {
    await browser.permissions.remove(DOWNLOADS).catch(() => false);
  }
  await setFeature('captureSaves', on);
  await renderSavesWarning();
}

/**
 * Shown only when the switch is on and the browser's grant is gone — and the switch itself is
 * hidden where the browser's `permissions` API does not recognize `downloads` at all (Safari;
 * `savesPermissionSupported`, `extension/src/saves.ts`), because asking `permissions.contains` or
 * `.request` there throws before the manifest is even read (measured 2026-11-06, incident in
 * docs/traps-browser-platform.md). Feature-detected, never inferred from the browser's name.
 */
async function renderSavesWarning(): Promise<void> {
  const supported = await savesPermissionSupported();
  const row = document.querySelector<HTMLElement>('[data-feature="captureSaves"]');
  if (row) row.hidden = !supported;
  if (!supported) {
    $('saves-warning').hidden = true;
    return;
  }
  const { features } = await loadSettings();
  const granted = await browser.permissions.contains(DOWNLOADS);
  $('saves-warning').hidden = !features.captureSaves || granted;
}

function renderMethods(): void {
  // Developer detail: which protocol methods each switch covers. Method names are not translated.
  const expander = $<Adw.ExpanderRow>('methods');
  for (const feature of FEATURES) {
    const methods = (Object.keys(FEATURE_OF) as Method[]).filter((m) => FEATURE_OF[m] === feature);
    // A switch no method is behind (captureSaves, ownTabs) has nothing to list; the listed AMO build has no scripts.
    if (!methods.length || (__AMO_LISTED__ && feature === 'script')) continue;
    const row = document.createElement('adw-action-row');
    row.className = 'monospace-subtitle';
    row.setAttribute('title', featureLabel(feature));
    row.setAttribute('subtitle', methods.join(', '));
    expander.append(row);
  }
}

// --- tabs, windows and sessions: the person's own controls, no agent needed ------------------

function button(
  label: string,
  onClick: () => Promise<void>,
  look: { icon?: string; destructive?: boolean } = {},
): Gtk.Button {
  const b = document.createElement('gtk-button') as Gtk.Button;
  if (look.icon) {
    b.setAttribute('icon-name', look.icon);
    // An icon-only button takes its accessible name from the tooltip.
    b.setAttribute('tooltip-text', label);
    b.toggleAttribute('circular', true);
  } else b.setAttribute('label', label);
  b.setAttribute('slot', 'suffix');
  b.toggleAttribute('flat', true);
  if (look.destructive) b.toggleAttribute('destructive', true);
  b.addEventListener('click', () => void onClick());
  return b;
}

const when = (ms: number) =>
  new Date(ms).toLocaleString(uiLanguage(), { dateStyle: 'medium', timeStyle: 'short' });

const counts = (windows: number, tabs: number) => `${plural('windows', windows)}, ${plural('tabs', tabs)}`;

/** The tab list as the row's hover text. */
const hoverList = (row: HTMLElement, lines: string[]) => hoverText(row, lines.join('\n'));

const sessionName = (s: SavedSession) => (s.kind === 'auto' ? when(s.savedAt) : s.name);

function sessionRow(session: SavedSession): HTMLElement {
  const tabs = session.windows.reduce((n, w) => n + w.tabs.length, 0);
  const row = document.createElement('adw-action-row');
  row.setAttribute('title', sessionName(session));
  row.setAttribute(
    'subtitle',
    [
      counts(session.windows.length, tabs),
      ...(session.kind === 'auto' ? [] : [when(session.savedAt)]),
      ...(session.kind === 'agent' ? [t('session_by_agent')] : []),
    ].join(' · '),
  );
  row.append(
    button(t('action_restore'), async () => {
      const { policy } = await loadSettings();
      await restoreSession(session, policy, 'new-windows');
    }),
    // Deleting is undoable from the toast, the GNOME way, instead of asking first.
    button(
      t('action_delete'),
      async () => {
        await updateSessions((all) => all.filter((s) => s.name !== session.name));
        await renderSessions();
        toast(t('session_deleted', sessionName(session)), {
          buttonLabel: t('action_undo'),
          onAction: () =>
            void updateSessions((all) => upsertSession(all, session)).then(() => renderSessions()),
        });
      },
      { icon: 'user-trash-symbolic', destructive: true },
    ),
  );
  return row;
}

async function renderSessions(): Promise<void> {
  const sessions = (await loadSessions()).sort((a, b) => b.savedAt - a.savedAt);
  const named = sessions.filter((s) => s.kind !== 'auto');
  const autos = sessions.filter((s) => s.kind === 'auto');
  const group = $<Adw.PreferencesGroup>('sessions');
  const autoRow = $<Adw.ExpanderRow>('autos');
  for (const old of group.querySelectorAll('adw-action-row')) old.remove();
  for (const old of autoRow.querySelectorAll('adw-action-row')) old.remove();
  autoRow.setAttribute('subtitle', autos.length === 0 ? t('autos_empty') : String(autos.length));
  for (const s of named) {
    const row = sessionRow(s);
    group.addRow(row);
    hoverList(row, tabLines(s));
  }
  for (const s of autos) {
    const row = sessionRow(s);
    autoRow.append(row);
    hoverList(row, tabLines(s));
  }
}

const tabLines = (s: SavedSession) => s.windows.flatMap((w) => w.tabs.map((tab) => tab.title || tab.url));

async function renderClosed(): Promise<void> {
  const group = $<Adw.PreferencesGroup>('closed');
  for (const old of group.querySelectorAll('adw-action-row')) old.remove();
  const api = sessionsApi();
  const items = api ? await api.getRecentlyClosed({ maxResults: 25 }).catch(() => []) : [];
  const windows = items.filter((i) => i.window && i.window.type !== 'popup' && !i.window.incognito);
  markEmpty(group, windows.length === 0 ? t('closed_empty') : null);
  for (const item of windows) {
    const tabs = item.window!.tabs ?? [];
    const hosts = [...new Set(tabs.map((tab) => hostOf(tab.url)).filter(Boolean))];
    const row = document.createElement('adw-action-row');
    row.setAttribute('title', plural('tabs', tabs.length));
    row.setAttribute('subtitle', hosts.slice(0, 4).join(', ') + (hosts.length > 4 ? ', …' : ''));
    row.append(
      button(t('action_restore'), async () => {
        await api!.restore(item.window!.sessionId);
        await renderClosed();
      }),
    );
    group.addRow(row);
    hoverList(
      row,
      tabs.map((tab) => tab.title || tab.url || ''),
    );
  }
}

const NAME_MESSAGES: Record<SessionNameIssue, () => string> = {
  type: () => t('session_name_empty'),
  empty: () => t('session_name_empty'),
  whitespace: () => t('session_name_whitespace'),
  length: () => t('session_name_too_long', MAX_NAME),
  control: () => t('session_name_control'),
  reserved: () => t('session_name_reserved', AUTOSAVE_PREFIX),
};

async function setupTabs(): Promise<void> {
  const settings = await loadSettings();
  const askSites = $<Adw.SwitchRow>('ask-sites');
  setQuietly(askSites, settings.askOnDemand);
  onToggle(askSites, (on) => void saveSettings({ askOnDemand: on }));
  const confirmClose = $<Adw.SwitchRow>('confirm-close');
  const autosave = $<Adw.SwitchRow>('autosave');
  setQuietly(confirmClose, settings.confirmClose);
  setQuietly(autosave, settings.autosave);
  onToggle(confirmClose, (on) => void saveSettings({ confirmClose: on }));
  onToggle(autosave, (on) => void saveSettings({ autosave: on }));

  const nameRow = $<Adw.EntryRow>('session-name');
  const save = async () => {
    const name = nameRow.text.trim();
    const issue = sessionNameIssue(name);
    if (issue) return toast(NAME_MESSAGES[issue]());
    const { session } = await capture(name, 'saved');
    if (session.windows.length === 0) return toast(t('session_nothing_open'));
    await updateSessions((all) => upsertSession(all, session));
    nameRow.text = '';
    toast(t('session_saved', name));
    await renderSessions();
  };
  $('session-save').addEventListener('click', () => void save());
  nameRow.addEventListener('entry-activated', () => void save());

  await renderSessions();
  await renderClosed();
}

// --- connection ------------------------------------------------------------------------------

const RESULT: Partial<Record<UiState, MessageKey>> = {
  ready: 'pairing_connected',
  working: 'pairing_connected',
  offline: 'pairing_saved_offline',
  unauthorized: 'banner_unauthorized',
  protocol: 'banner_protocol',
};

async function connect(): Promise<void> {
  const token = $<Adw.PasswordEntryRow>('token').text.trim();
  if (!token) return toast(t('pairing_need_token'));
  const save = $<Gtk.Button>('save');
  save.toggleAttribute('disabled', true);
  await saveSettings({
    token,
    port: $<Adw.SpinRow>('port').value,
    portCount: $<Adw.SpinRow>('port-count').value,
  });
  await browser.runtime.sendMessage({ type: 'reconnect' });
  // The outcome is a toast: the person just clicked here, and a line beside the button would stay.
  let current = await status();
  for (let i = 0; i < 10 && current?.state === 'offline'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    current = await status();
  }
  await renderState();
  save.toggleAttribute('disabled', false);
  const key = RESULT[stateOf(current?.state, false)];
  if (key) toast(t(key));
}

function renderRange(): void {
  const base = $<Adw.SpinRow>('port').value;
  const count = $<Adw.SpinRow>('port-count').value;
  $('ports').setAttribute('subtitle', count === 1 ? String(base) : t('ports_range', base, base + count - 1));
}

async function main(): Promise<void> {
  const info = await browserInfo().catch(() => undefined);
  browserName = info?.name ?? '';
  family = info?.family;
  const settings = await loadSettings();
  $<Adw.PasswordEntryRow>('token').text = settings.token;
  $<Adw.SpinRow>('port').value = settings.port;
  $<Adw.SpinRow>('port-count').value = settings.portCount;
  renderRange();
  for (const id of ['port', 'port-count']) $(id).addEventListener('notify::value', renderRange);
  $('save').addEventListener('click', () => void connect());
  $('get-app').addEventListener('click', () => void browser.tabs.create({ url: siteUrl(uiLanguage()) }));

  $('pause-row').append(prefixIcon('media-playback-pause-symbolic'));
  $('confirm-close').append(prefixIcon('window-close-symbolic'));
  $('ask-sites').append(prefixIcon('dialog-question-symbolic'));
  $('autosave').append(prefixIcon('document-open-recent-symbolic'));
  $('pairing').append(infoButton('pairing_info'));
  $('features').append(infoButton('features_info'));
  $('shots-grant').addEventListener('click', async () => {
    // First await after the click, for the same user-gesture reason as the switch.
    const outcome = await requestAllUrls();
    if (outcome === 'granted') await renderShotsWarning();
    else toast(t(outcome === 'silent' ? 'screenshots_safari_setting' : 'screenshots_denied'));
  });
  $('net-grant').addEventListener('click', async () => {
    if (await browser.permissions.request(NETWORK)) await renderNetWarning();
    else toast(t('network_denied'));
  });
  $('saves-grant').addEventListener('click', async () => {
    if (await browser.permissions.request(DOWNLOADS)) await renderSavesWarning();
    else toast(t('saves_denied'));
  });
  setupOwnTabs();
  renderMethods();

  const features = $('features');
  const onChange = {
    screenshot: (row: Adw.SwitchRow, on: boolean) => void setScreenshots(row, on),
    network: (row: Adw.SwitchRow, on: boolean) => void setNetwork(row, on),
    captureSaves: (row: Adw.SwitchRow, on: boolean) => void setCaptureSaves(row, on),
    httpAuth: (row: Adw.SwitchRow, on: boolean) => void setHttpAuth(row, on),
    ownTabs: (row: Adw.SwitchRow, on: boolean) => void setOwnTabs(row, on),
  };
  // Each part on its own: one failing call must leave the others rendered. The section's own name
  // and the error go in the FIRST string argument — Safari's error list in Settings → Extensions
  // shows only that first argument (measured, incident 2026-11-06, docs/traps-browser-platform.md),
  // so naming the section there is what makes that list point at a cause instead of one undifferentiated line.
  const guarded = (name: string, part: () => Promise<unknown>) =>
    part().catch((err) => console.error(`options: section ${name} failed: ${err}`));
  await Promise.all([
    guarded('setupPause', setupPause),
    guarded('renderState', renderState),
    guarded('renderSites', renderSites),
    guarded('setupTabs', setupTabs),
    guarded('setupHistory', async () => setupHistory()),
    guarded('renderFeatures', () => renderFeatures(features, onChange).then(renderOwnTabs)),
    guarded('renderShotsWarning', renderShotsWarning),
    guarded('renderNetWarning', renderNetWarning),
    guarded('renderSavesWarning', renderSavesWarning),
    guarded('renderHttpAuthSupport', renderHttpAuthSupport),
  ]);
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.paused) void renderState();
    if (changes.features || changes.grants) {
      void renderFeatures(features, onChange);
      void renderOwnTabs();
      void renderShotsWarning();
      void renderNetWarning();
      void renderSavesWarning();
    }
  });
  setInterval(() => void renderState().catch(() => undefined), 2000);
  // The popup's "Show all" opens this page at its activity.
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}

function setupLegalLinks(): void {
  (document.getElementById('privacy-link') as HTMLAnchorElement).href = siteUrl(uiLanguage(), 'privacy/');
  (document.getElementById('legal-link') as HTMLAnchorElement).href = siteUrl(uiLanguage(), 'legal-notice/');
}

setupLegalLinks();
void main();

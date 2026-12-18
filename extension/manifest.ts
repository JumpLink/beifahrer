/**
 * The manifest, per build target. One function instead of a framework config: the two flavours
 * differ in five keys, and spelling those out is shorter than learning which ones a tool converts.
 *
 * A target names what to PACKAGE, never what is RUNNING: `chrome-mv3` and `edge-mv3` ship the same
 * bundle and the same manifest, because Edge is Chromium — one engine, one manifest — and the
 * family the agent is told about comes from the browser's own user agent at hello
 * (packages/core/src/browser-family.ts). So a target added here can never leak a new family onto
 * the wire.
 */

import type { ToolbarInk } from '@beifahrer/core';

export type Target = 'chrome-mv3' | 'edge-mv3' | 'firefox-mv2' | 'safari-mv3';

export const TARGETS: readonly Target[] = ['chrome-mv3', 'edge-mv3', 'firefox-mv2', 'safari-mv3'];

// Host access is OPTIONAL and granted per host, at the moment the person raises a site above
// `none` in the popup. The browser's own permission prompt therefore mirrors beifahrer's policy: a
// site the person never allowed is one the extension cannot even inject into, so a bug in the
// policy check cannot widen access past what the browser granted.
//
// `<all_urls>` is optional too: Chromium's `captureVisibleTab` accepts nothing narrower (and
// Firefox does not even define it without). It is requested separately, from the options page,
// when the person switches screenshots on. `http://*/*` + `https://*/*` together are the
// temporary "all sites" grant (ADR 0010), requested from the popup and removed when it ends —
// kept apart from `<all_urls>` so that ending one never takes the other away.
const HOSTS = ['http://*/*', 'https://*/*', '<all_urls>'];

/**
 * `webRequest` is OPTIONAL, and off until the person grants it.
 *
 * Not a detail: the permission is a request log of everything this browser does, and unlike a host
 * permission it cannot be narrowed to one site — there is no per-origin form of it. So it is not in
 * the install prompt of a project whose whole claim is that nothing leaves the device, it is asked
 * for in the same click as the feature switch (options page, first await after the click for
 * Firefox's user gesture), and `page.network` is refused by the feature switch before the browser
 * is ever asked.
 *
 * `downloads` is optional for the same reason and asked for the same way (switch "Take saves a page
 * starts out of sight", ADR 0019). It cannot be narrowed to a site either: it lets the extension see
 * and cancel every download the browser makes, which is why the code touches only a blob of the tab
 * being captured, and only while a capture is running.
 */
const API = ['webRequest', 'downloads'];

/**
 * The permission that lets an extension ANSWER a browser sign-in dialog (ADR 0033), optional for the
 * same reason as `webRequest`: it is a grant over every site, not one. Chromium MV3 names it
 * `webRequestAuthProvider` (no `webRequestBlocking` there); Firefox MV2 names it `webRequestBlocking`.
 * Safari has neither, and the switch says so. The options page asks for whichever the manifest lists.
 */
const AUTH_PERMISSION = { mv3: 'webRequestAuthProvider', mv2: 'webRequestBlocking' } as const;

/**
 * Where Firefox looks for a newer signed build (issue #3).
 *
 * The extension is signed as an UNLISTED add-on, so AMO hosts nothing a person can install from —
 * and a self-distributed add-on installed from a file updates itself ONLY through this URL
 * (Extension Workshop, "Distributing an add-on yourself"). Without it, `sign.sh` produces an .xpi
 * that a person installs once and then updates by hand, forever.
 *
 * **The URL must never change, because Firefox keeps the one from the INSTALLED version.** A copy
 * that moves or dies cannot be pointed anywhere else from the add-on side: only an enterprise
 * `ExtensionSettings` policy can redirect it, so a mistake here is permanent for everyone who
 * installed that copy. Hence `releases/latest/download/`, which GitHub resolves to the newest
 * release on every request (measured 2026-10-01: a 302 to the per-release asset URL, ending on an
 * `https://release-assets.githubusercontent.com/…` URL, which is what `update_link` must be). It
 * also means the ASSET must be named without a version — the same reason gjsify publishes
 * `cli.gjs.mjs` rather than `cli-0.52.0.mjs`, so one URL serves every release.
 *
 * **`web-ext lint` calls this key an error (MANIFEST_UPDATE_URL), and it is not one.** The rule it
 * enforces (addons-linter.js:3559) is that a Mozilla-HOSTED add-on may not name its own update
 * source; an unlisted add-on is self-hosted by definition, and `web-ext sign` never runs the linter
 * at all (util/manifest.js checks only name, version and id). Lint with `--self-hosted`. Do not
 * "fix" this by deleting the key: an installed copy keeps whatever URL it was handed.
 */
export const UPDATE_URL = 'https://github.com/JumpLink/beifahrer/releases/latest/download/updates.json';

/**
 * The add-on id AMO signs against, and the oldest Firefox that may install it. `scripts/updates-json.ts`
 * reads both out of here rather than repeating them: an id that differs between the manifest and the
 * update manifest is an update nobody receives.
 */
export const GECKO_ID = 'beifahrer@jumplink.eu';
export const GECKO_STRICT_MIN_VERSION = '140.0';

/**
 * The manifest's suggested binding for `toggle-pause`. The person can rebind it in the browser
 * (extension/src/shortcut.ts reads what they actually have, via `commands.getAll()`); this is
 * only the default, and the fallback where that API does not exist.
 */
export const TOGGLE_PAUSE_SHORTCUT = 'Alt+Shift+B';

/** Toolbar and store icons, all derived from the app icon in data/icons/ (scripts/icons.ts). */
export const ICON_SIZES = [16, 32, 48, 128] as const;

export const ICON_VARIANTS = ['idle', 'active', 'paused', 'offline', 'wide', 'wide-active'] as const;
export type IconVariant = (typeof ICON_VARIANTS)[number];

/**
 * Where an icon lives in the build: PNGs rendered from the SVG sources (scripts/icons.ts), for
 * every browser. Firefox was given the SVGs at first — they showed in about:debugging and stayed
 * BLANK in the toolbar button (measured, Firefox 155, 2026-09-25), so it gets the PNGs Chromium
 * already had.
 */
export function iconPaths(_target: Target, variant: IconVariant, ink?: ToolbarInk): Record<string, string> {
  const out: Record<string, string> = {};
  for (const size of ICON_SIZES) out[String(size)] = `icons/${iconFile(variant, size, ink)}`;
  return out;
}

/** The dark ink (for light toolbars) has the plain name; the light ink adds `-light` (scripts/icons.ts). */
export const iconFile = (variant: IconVariant, size: number, ink: ToolbarInk = 'dark'): string =>
  `${variant}${ink === 'light' ? '-light' : ''}-${size}.png`;

export interface ManifestInput {
  version: string;
  /** E2E builds only: host patterns granted up front, because a test cannot click a prompt. */
  e2eHosts?: string[];
  /**
   * E2E builds only: API permissions granted up front, for the same reason. `webRequest` and `downloads` are the ones
   * that need it — a request log cannot be tested through a prompt nobody can answer, and the test
   * for the refusal is the build that does NOT have it.
   */
  e2eApiPermissions?: string[];
  /**
   * Firefox only: the copy AMO hosts as a LISTED add-on. AMO refuses a listed version that names
   * its own update source (MANIFEST_UPDATE_URL), and Firefox then asks AMO for updates by id, so
   * this build drops `update_url` and nothing else. The self-hosted XPI keeps it (see UPDATE_URL).
   */
  amoListed?: boolean;
}

export function manifestFor(
  target: Target,
  { version, e2eHosts = [], e2eApiPermissions = [], amoListed = false }: ManifestInput,
): Record<string, unknown> {
  // Safari takes the Chromium flavour: MV3, a service worker, `scripting`. What it lacks
  // (tab groups, the recently-closed list, per-origin optional hosts) is feature-detected at
  // run time, like on every other engine, rather than trimmed from the manifest. Edge is Chromium,
  // so it needs no branch of its own: it is the `chrome-mv3` manifest, deliberately and in full.
  const mv3 = target !== 'firefox-mv2';
  // `sessions`: the browser's recently-closed list, so a window closed by mistake comes back.
  // `tabGroups`: naming and colouring tab groups (Chromium; Firefox ≥ 139). Both are used only
  // behind the person's "Let the agent manage tabs and windows" switch, and for the person's own
  // restore buttons in the options page.
  const permissions: string[] = [
    'tabs',
    'storage',
    'alarms',
    'sessions',
    'tabGroups',
    ...(mv3 ? ['scripting'] : []),
  ];
  // `offscreen` (Chromium only, no install warning: developer.chrome.com/docs/extensions/reference/permissions-list):
  // the service worker has no `matchMedia`, so a tiny offscreen document reports the colour scheme
  // for the toolbar's ink (src/scheme.ts).
  if (target === 'chrome-mv3' || target === 'edge-mv3') permissions.push('offscreen');
  const action = {
    default_title: '__MSG_extName__',
    default_popup: 'popup.html',
    // "Not connected" until the background knows better (src/toolbar.ts).
    default_icon: iconPaths(target, 'offline'),
  };
  return {
    manifest_version: mv3 ? 3 : 2,
    name: '__MSG_extName__',
    // Store listings and the browser's extension list show these in the person's language
    // (_locales/, checked by scripts/locales.ts). `en` is the fallback for every other one.
    default_locale: 'en',
    description: '__MSG_extDescription__',
    version,
    icons: iconPaths(target, 'active'),
    // `<all_urls>` is both a host and an "API" permission as far as an E2E build is concerned
    // (scripts/build.ts puts it on both lists, because MV3 reads one and MV2 the other), and the
    // second copy on MV2 would be a duplicate entry in `permissions`. A set, once.
    permissions: [...new Set([...permissions, ...(mv3 ? [] : e2eHosts), ...e2eApiPermissions])],
    ...(mv3
      ? {
          optional_host_permissions: HOSTS,
          // `webRequest` is an API permission, so it is listed on its own and stays optional even in
          // MV3 (see the note on API above).
          optional_permissions: target === 'safari-mv3' ? API : [...API, AUTH_PERMISSION.mv3],
          ...(e2eHosts.length ? { host_permissions: e2eHosts } : {}),
        }
      : { optional_permissions: [...HOSTS, ...API, AUTH_PERMISSION.mv2] }),
    // Firefox puts a new extension's button into the Extensions (puzzle) menu unless the manifest
    // asks for the toolbar. The icon IS the "an agent is in your browser" signal, so it must be
    // visible without the person digging for it. Chromium has no equivalent: pinning there is manual.
    ...(mv3 ? { action } : { browser_action: { ...action, default_area: 'navbar' } }),
    // Safari gets a non-persistent background PAGE, not a service worker: in Safari 27's extension
    // service worker `new WebSocket('ws://127.0.0.1:…')` blocks the worker for good — no error, no
    // CPU, no further event, so every page waiting on it stays white. The same bundle in a
    // background page connects at once (measured 2026-09-25, docs/traps-browser-platform.md).
    background:
      target === 'safari-mv3'
        ? { scripts: ['background.js'], persistent: false }
        : mv3
          ? { service_worker: 'background.js' }
          : { scripts: ['background.js'] },
    options_ui: { page: 'options.html', open_in_tab: true },
    // The kill switch from the keyboard. Only the person can press it; the bridge cannot.
    commands: {
      'toggle-pause': {
        suggested_key: { default: TOGGLE_PAUSE_SHORTCUT },
        description: '__MSG_commandTogglePause__',
      },
    },
    ...(target === 'firefox-mv2'
      ? {
          browser_specific_settings: {
            gecko: {
              id: GECKO_ID,
              strict_min_version: GECKO_STRICT_MIN_VERSION,
              // Mozilla counts data handed to a native app as transmission (ADR 0032). Page content,
              // URLs and actions go over the loopback socket to the bridge and on to the person's
              // agent: that is the primary function, so it is required. One-time codes and QR logins
              // flow only behind their own off-by-default switches, so that category is optional.
              data_collection_permissions: {
                required: ['websiteContent', 'websiteActivity', 'browsingActivity'],
                optional: ['authenticationInfo'],
              },
              ...(amoListed ? {} : { update_url: UPDATE_URL }),
            },
            // No `gecko_android`: the extension alone does nothing on Android while the app has no
            // Android port (#284), and AMO reads the key as "available for Firefox for Android".
            // Add it back, with strict_min_version 142.0 (data_collection_permissions), with that port.
          },
        }
      : {}),
  };
}

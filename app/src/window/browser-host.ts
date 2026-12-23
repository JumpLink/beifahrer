/**
 * The edge of `browser-model.ts` (ADR 0026): asks GIO which browser is the default and which can
 * open a link. What needs no GIO is in `browser-profiles.ts`, which the bridge uses too.
 * It only reads. Launching a browser with a link is the one action, and it is the person's click.
 */

import Gio from 'gi://Gio?version=2.0';

import { detectInstall } from '../frontends/cli/install.ts';
import { browserChoices, browserOfApp, type BrowserEntry, type BrowserId } from './browser-model.ts';
import { foundBrowsers } from './browser-profiles.ts';

/** The browser the person opens links with, or null when GIO names none or one we do not know. */
export function defaultBrowserId(): BrowserId | null {
  try {
    const app = Gio.AppInfo.get_default_for_uri_scheme('https');
    return app ? browserOfApp(app.get_id(), app.get_executable()) : null;
  } catch {
    return null;
  }
}

/** The list to choose from: the default browser first, then what was found on this computer. */
export function currentChoices(platform: string = process.platform): BrowserEntry[] {
  return browserChoices(foundBrowsers(platform), defaultBrowserId());
}

/** Opens `uri` in the default handler: the way out when no browser can be addressed. */
export function openWithDefault(uri: string): boolean {
  try {
    return Gio.AppInfo.launch_default_for_uri(uri, null);
  } catch {
    return false;
  }
}

/**
 * Opens `uri` IN the given browser, so a signed file or a store page lands where the person wants
 * the extension. Falls back to the default handler when no such application is known, it cannot take
 * a link, the launch fails, or the window is sandboxed (a portal opens the link there anyway).
 */
export function openInBrowser(
  id: BrowserId,
  uri: string,
  sandboxed: boolean = detectInstall().flatpak === true,
): boolean {
  if (!sandboxed) {
    try {
      const app = Gio.AppInfo.get_all().find(
        (a) => a.should_show() && a.supports_uris() && browserOfApp(a.get_id(), a.get_executable()) === id,
      );
      if (app && app.launch_uris([uri], null)) return true;
    } catch {
      // fall through to the default handler
    }
  }
  return openWithDefault(uri);
}

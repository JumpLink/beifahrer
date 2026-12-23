/**
 * Which browsers this computer has and whether Beifahrer's extension is in their profiles (ADR 0026):
 * the part of the edge that needs files only, no GIO. The window and the bridge's `browser_start`
 * (ADR 0034) both use it, and the bridge also runs on plain Node. It only reads.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { detectInstall, expandPath, resolvesOnHost } from '../frontends/cli/install.ts';
import {
  BROWSERS,
  chromiumHasExtension,
  chromiumProfileDirs,
  detectBrowsers,
  firefoxHasExtension,
  firefoxProfileDirs,
  manifestName,
  profileRoots,
  type BrowserId,
} from './browser-model.ts';

const read = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

const names = (path: string): string[] => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};

/** The browsers found on this computer, in table order. */
export function foundBrowsers(platform: string = process.platform): BrowserId[] {
  return detectBrowsers(platform, expandPath, { has: existsSync, onPath: (c) => resolvesOnHost(c) });
}

function firefoxInstalled(roots: string[]): boolean {
  for (const root of roots) {
    const ini = read(`${root}/profiles.ini`);
    if (ini === null) continue;
    for (const dir of firefoxProfileDirs(ini, root)) {
      const json = read(`${dir}/extensions.json`);
      if (json !== null && firefoxHasExtension(json)) return true;
    }
  }
  return false;
}

function chromiumInstalled(roots: string[]): boolean {
  const nameAtPath = (path: string) => {
    const manifest = read(`${path}/manifest.json`);
    return manifest === null
      ? null
      : manifestName(manifest, (locale) => read(`${path}/_locales/${locale}/messages.json`));
  };
  for (const root of roots) {
    for (const profile of chromiumProfileDirs(names(root))) {
      for (const file of ['Preferences', 'Secure Preferences']) {
        const json = read(`${root}/${profile}/${file}`);
        if (json !== null && chromiumHasExtension(json, nameAtPath)) return true;
      }
    }
  }
  return false;
}

/**
 * Per browser: is the extension in one of its profiles. Null where the window cannot look: inside a
 * Flatpak sandbox the profiles are not visible, and the only claim left is the connection.
 */
export function installedExtensions(
  platform: string = process.platform,
  sandboxed: boolean = detectInstall().flatpak === true,
): Map<BrowserId, boolean | null> {
  const found = new Map<BrowserId, boolean | null>();
  for (const b of BROWSERS) {
    if (b.kind === 'safari') continue;
    if (sandboxed) {
      found.set(b.id, null);
      continue;
    }
    const roots = profileRoots(b.id, platform)
      .map((r) => expandPath(r))
      .filter((r) => existsSync(r));
    found.set(b.id, b.kind === 'firefox' ? firefoxInstalled(roots) : chromiumInstalled(roots));
  }
  return found;
}

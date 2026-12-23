/**
 * Start the person's browser when none is connected (ADR 0034). The one thing Beifahrer does outside
 * a browser for an agent, so it is kept small: a known browser, no arguments, never a URL. A URL on a
 * command line would open a page with the person's cookies and no policy in front of it; the agent
 * opens pages with `tab_open`, through the extension, once the browser is connected.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { BridgeStatus } from '@beifahrer/core';

import { detectInstall, expandPath, resolvesOnHost } from './frontends/cli/install.ts';
import { browserOfApp, browserOfName, specOf, type BrowserId, type Probe } from './window/browser-model.ts';
import { foundBrowsers, installedExtensions } from './window/browser-profiles.ts';

type Env = Record<string, string | undefined>;

/** What the decision needs from this computer. A fake in the tests, so no test opens a browser. */
export interface StartHost {
  platform: string;
  /** Inside a Flatpak sandbox no program of the host can be started. */
  sandboxed: boolean;
  /** Browsers found here. */
  found(): BrowserId[];
  /** The person's default browser, where the platform says. */
  defaultBrowser(): BrowserId | null;
  /** Is the extension in it? Null or absent where the profile cannot be read. */
  installed(): ReadonlyMap<BrowserId, boolean | null>;
  /** The command that starts it, or null when none is known. */
  command(id: BrowserId): string[] | null;
  /** Start it. The function returned says why it failed, or null while nothing speaks against it. */
  launch(argv: string[]): () => string | null;
}

export type StartResult =
  | { ok: true; name: string; started: boolean; connected: boolean; id?: string; note?: string }
  | { ok: false; message: string };

/**
 * Which browser to start when the agent named none: the default one, unless its profile was read and
 * the extension is not in it; then the first that has the extension. Null when nothing qualifies.
 */
export function pickBrowser(
  found: readonly BrowserId[],
  defaultId: BrowserId | null,
  installed: ReadonlyMap<BrowserId, boolean | null>,
): BrowserId | null {
  const order = defaultId ? [defaultId, ...found.filter((id) => id !== defaultId)] : [...found];
  if (defaultId && installed.get(defaultId) !== false) return defaultId;
  return (
    order.find((id) => installed.get(id) === true) ?? order.find((id) => installed.get(id) !== false) ?? null
  );
}

/** The command for a browser: what PATH resolves, else its known install location. */
export function commandFor(
  id: BrowserId,
  platform: string,
  probe: Probe,
  expand: (path: string) => string = expandPath,
): string[] | null {
  const spec = specOf(id);
  const onPath = spec.commands.find((c) => probe.onPath(c));
  if (onPath) return [onPath];
  const file = (spec.files[platform] ?? []).map(expand).find((f) => probe.has(f));
  if (!file) return null;
  return platform === 'darwin' ? ['open', '-a', file] : [file];
}

const DISPLAY_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE',
  'DBUS_SESSION_BUS_ADDRESS',
];

/**
 * The environment a browser starts with. MCP clients may start a server with little more than PATH
 * and HOME (the TypeScript SDK does), and a browser without a display just exits, so on Linux the
 * missing session variables come from `sessionEnv` (systemd's user manager). The library paths
 * `gjsify run` sets for the bridge itself must not reach another program.
 */
export function browserEnv(env: Env, platform: string, sessionEnv: () => string): Env {
  const { LD_LIBRARY_PATH: _l, GI_TYPELIB_PATH: _g, ...out } = env;
  if (platform !== 'linux' || out.DISPLAY || out.WAYLAND_DISPLAY) return out;
  for (const line of sessionEnv().split('\n')) {
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    if (at > 0 && DISPLAY_KEYS.includes(key) && !out[key]) out[key] = line.slice(at + 1);
  }
  return out;
}

const run = (command: string, args: string[], env: Env = process.env): string => {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      timeout: 3_000,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
};

function launch(argv: string[]): () => string | null {
  const uid = process.getuid?.();
  const base: Env = {
    ...process.env,
    ...(process.platform === 'linux' && !process.env.XDG_RUNTIME_DIR && uid !== undefined
      ? { XDG_RUNTIME_DIR: `/run/user/${uid}` }
      : {}),
  };
  const env = browserEnv(base, process.platform, () =>
    run('systemctl', ['--user', 'show-environment'], base),
  );
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY)
    return () => 'there is no graphical session to open a window in';
  let failure: string | null = null;
  // Detached with no pipes: the browser is the person's and has to outlive this agent session.
  const child = spawn(argv[0]!, argv.slice(1), {
    detached: true,
    stdio: 'ignore',
    env: env as NodeJS.ProcessEnv,
  });
  child.on('error', (err: Error) => (failure = err.message));
  // 0 is a browser that handed over to the one already running.
  child.on('exit', (code: number | null) => {
    if (code) failure = `${argv[0]} exited with code ${code}`;
  });
  child.unref();
  return () => failure;
}

export function startHost(platform: string = process.platform): StartHost {
  return {
    platform,
    sandboxed: detectInstall().flatpak === true,
    found: () => foundBrowsers(platform),
    defaultBrowser: () =>
      platform === 'linux' ? browserOfApp(run('xdg-settings', ['get', 'default-web-browser']).trim()) : null,
    installed: () => installedExtensions(platform),
    command: (id) => commandFor(id, platform, { has: existsSync, onPath: (c) => resolvesOnHost(c) }),
    launch,
  };
}

/** Below the 60 s an MCP client waits for an answer by default. */
export const CONNECT_WAIT_MS = 45_000;

/**
 * How old a session has to be before "nobody is connected" means anything: the extension looks for
 * new sessions every few seconds, and a browser that is running must not get a second window only
 * because the agent was quicker.
 */
export const SETTLE_MS = 8_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface StartTimes {
  waitMs?: number;
  settleMs?: number;
  pollMs?: number;
}

/**
 * Start `wanted` (or the browser `pickBrowser` names) and wait until its extension has connected to
 * this session. Answers without starting anything when it is connected already, when the person
 * disconnected this session, or when the extension is known not to be in it.
 */
export async function startBrowser(
  host: StartHost,
  status: () => Promise<BridgeStatus>,
  wanted?: BrowserId,
  { waitMs = CONNECT_WAIT_MS, settleMs = SETTLE_MS, pollMs = 500 }: StartTimes = {},
): Promise<StartResult> {
  let now = await status();
  // A browser that just went away may only be reloading its extension, so that starts the wait anew.
  const settled = () =>
    Math.max(Date.parse(now.session.startedAt), Date.parse(now.disconnected?.at ?? '') || 0) + settleMs;
  const dismissed = () => now.disconnected?.by === 'person';
  const find = (id?: BrowserId) => now.browsers.find((b) => !id || browserOfName(b.browser.name) === id);
  while (!find(wanted) && !dismissed() && Date.now() < settled()) {
    await sleep(pollMs);
    now = await status();
  }
  const here = find(wanted);
  if (here) return { ok: true, name: here.browser.name, started: false, connected: true, id: here.id };
  if (dismissed())
    return refuse(
      'the person disconnected this session in the browser. That is their decision: do not start a browser, ask them to reconnect it.',
    );
  if (host.sandboxed)
    return refuse(
      'Beifahrer runs in a Flatpak sandbox and cannot start programs. Ask the person to open the browser.',
    );
  const installed = host.installed();
  const id = wanted ?? pickBrowser(host.found(), host.defaultBrowser(), installed);
  if (!id)
    return refuse(
      'no browser with the Beifahrer extension was found on this computer. Ask the person to install it.',
    );
  const name = specOf(id).name;
  if (installed.get(id) === false)
    return refuse(
      `the Beifahrer extension is not installed in ${name}, so starting it would not help. Ask the person to install it.`,
    );
  const argv = host.command(id);
  if (!argv) return refuse(`${name} was not found on this computer`);
  const failed = host.launch(argv);
  for (const deadline = Date.now() + waitMs; Date.now() < deadline;) {
    await sleep(pollMs);
    now = await status();
    const came = find(id);
    if (came) return { ok: true, name: came.browser.name, started: true, connected: true, id: came.id };
    const why = failed();
    if (why) return refuse(`${name} could not be started: ${why}`);
  }
  return {
    ok: true,
    name,
    started: true,
    connected: false,
    note:
      `${name} was started, but its extension has not connected within ${Math.round(waitMs / 1000)} s. ` +
      'It may still be starting: look at browsers_list. If it stays empty, the extension is missing, switched off or not paired; ask the person. Do not start it again.',
  };
}

function refuse(message: string): StartResult {
  return { ok: false, message };
}

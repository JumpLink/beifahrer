import { describe, expect, it } from '@gjsify/unit';
import type { BridgeStatus, ConnectedBrowser } from '@beifahrer/core';

import {
  browserEnv,
  commandFor,
  pickBrowser,
  startBrowser,
  type StartHost,
} from '../../../src/browser-start.ts';
import { registerTools } from '../../../src/frontends/mcp/tools.ts';
import type { BrowserId } from '../../../src/window/browser-model.ts';
import { createRecorder } from './recorder.ts';

// ADR 0034. Every launch here is a fake: a test that opened a browser would open the person's.
const FAST = { waitMs: 60, settleMs: 0, pollMs: 5 };

const browser = (name: string, id: string) =>
  ({
    id,
    browser: { family: 'firefox', name, version: '1' },
    extension: { version: '1', manifestVersion: 2 },
    capabilities: [],
    connectedAt: '',
  }) as unknown as ConnectedBrowser;

const statusOf = (browsers: ConnectedBrowser[], extra: Partial<BridgeStatus> = {}): BridgeStatus => ({
  port: 1,
  version: '1',
  session: { label: 'x', pid: 1, instance: 'i', startedAt: new Date(0).toISOString() },
  browsers,
  ...extra,
});

function fakeHost(over: Partial<StartHost> = {}) {
  const launched: string[][] = [];
  const host: StartHost = {
    platform: 'linux',
    sandboxed: false,
    found: () => ['firefox'],
    defaultBrowser: () => 'firefox',
    installed: () => new Map<BrowserId, boolean | null>([['firefox', true]]),
    command: (id) => [id],
    launch: (argv) => {
      launched.push(argv);
      return () => null;
    },
    ...over,
  };
  return { host, launched };
}

export default async () => {
  await describe('browser_start: which browser', async () => {
    const map = (o: Partial<Record<BrowserId, boolean | null>>) =>
      new Map(Object.entries(o)) as Map<BrowserId, boolean | null>;
    await it('takes the default, unless the extension is known not to be in it', async () => {
      expect(pickBrowser(['firefox', 'chrome'], 'chrome', map({ firefox: true, chrome: null }))).toBe(
        'chrome',
      );
      expect(pickBrowser(['firefox', 'chrome'], 'chrome', map({ firefox: true, chrome: false }))).toBe(
        'firefox',
      );
    });
    await it('prefers the one with the extension, and names none when no browser has it', async () => {
      expect(pickBrowser(['firefox', 'chrome'], null, map({ firefox: null, chrome: true }))).toBe('chrome');
      expect(pickBrowser(['firefox'], null, map({ firefox: false }))).toBeNull();
      expect(pickBrowser([], null, map({}))).toBeNull();
    });
    await it('builds a command without arguments of the agent', async () => {
      const none = { has: () => false, onPath: () => false };
      expect(commandFor('firefox', 'linux', { ...none, onPath: (c) => c === 'firefox' })).toStrictEqual([
        'firefox',
      ]);
      expect(
        commandFor('firefox', 'linux', { ...none, has: (p) => p.endsWith('org.mozilla.firefox') }),
      ).toStrictEqual(['/var/lib/flatpak/exports/bin/org.mozilla.firefox']);
      expect(commandFor('firefox', 'darwin', { ...none, has: () => true })).toStrictEqual([
        'open',
        '-a',
        '/Applications/Firefox.app',
      ]);
      expect(commandFor('firefox', 'linux', none)).toBeNull();
    });
  });

  await describe('browser_start: the environment', async () => {
    await it('fills in the graphical session an MCP client left out, and nothing else', async () => {
      const session = () => 'WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nSECRET=x\n';
      const env = browserEnv(
        { PATH: '/bin', LD_LIBRARY_PATH: '/x', GI_TYPELIB_PATH: '/y' },
        'linux',
        session,
      );
      expect(env).toStrictEqual({ PATH: '/bin', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' });
    });
    await it('keeps the session it has', async () => {
      const never = () => {
        throw new Error('asked');
      };
      expect(browserEnv({ WAYLAND_DISPLAY: 'nested' }, 'linux', never)).toStrictEqual({
        WAYLAND_DISPLAY: 'nested',
      });
      expect(browserEnv({ PATH: '/bin' }, 'darwin', never)).toStrictEqual({ PATH: '/bin' });
    });
  });

  await describe('browser_start: starting', async () => {
    await it('starts it and answers once it has connected', async () => {
      const { host, launched } = fakeHost();
      const res = await startBrowser(
        host,
        async () => statusOf(launched.length ? [browser('Firefox', 'f1')] : []),
        undefined,
        FAST,
      );
      expect(res).toStrictEqual({ ok: true, name: 'Firefox', started: true, connected: true, id: 'f1' });
      expect(launched).toStrictEqual([['firefox']]);
    });
    await it('starts nothing when one is connected, also when it only just found the session', async () => {
      const { host, launched } = fakeHost();
      let asked = 0;
      const young = { session: { ...statusOf([]).session, startedAt: new Date().toISOString() } };
      const res = await startBrowser(
        host,
        async () => statusOf(++asked > 2 ? [browser('Firefox', 'f1')] : [], young),
        undefined,
        { ...FAST, settleMs: 5_000 },
      );
      expect(res.ok && !res.started && res.connected).toBe(true);
      expect(launched.length).toBe(0);
    });
    await it('starts the one asked for next to another that is connected', async () => {
      const { host, launched } = fakeHost({ installed: () => new Map([['chromium', null]]) });
      const res = await startBrowser(
        host,
        async () =>
          statusOf([browser('Firefox', 'f1'), ...(launched.length ? [browser('Chromium', 'c1')] : [])]),
        'chromium',
        FAST,
      );
      expect(res.ok && res.id).toBe('c1');
    });
    await it('never works around a disconnect of the person', async () => {
      const { host, launched } = fakeHost();
      const gone = { disconnected: { by: 'person' as const, browser: 'Firefox', at: '' } };
      const res = await startBrowser(host, async () => statusOf([], gone), undefined, FAST);
      expect(res.ok).toBe(false);
      expect(launched.length).toBe(0);
    });
    await it('gives a browser that only just went away the time to come back', async () => {
      const { host, launched } = fakeHost();
      let asked = 0;
      const lost = {
        disconnected: { by: 'lost' as const, browser: 'Firefox', at: new Date().toISOString() },
      };
      const res = await startBrowser(
        host,
        async () => (++asked > 2 ? statusOf([browser('Firefox', 'f1')]) : statusOf([], lost)),
        undefined,
        { ...FAST, settleMs: 5_000 },
      );
      expect(res.ok && !res.started).toBe(true);
      expect(launched.length).toBe(0);
    });
    await it('starts nothing without the extension or inside a sandbox', async () => {
      const bare = fakeHost({ installed: () => new Map([['firefox', false]]) });
      const boxed = fakeHost({ sandboxed: true });
      for (const { host, launched } of [bare, boxed]) {
        expect((await startBrowser(host, async () => statusOf([]), 'firefox', FAST)).ok).toBe(false);
        expect(launched.length).toBe(0);
      }
    });
    await it('says why a start failed, and that a silent one is not connected', async () => {
      const broken = fakeHost({ launch: () => () => 'exited with code 1' });
      const res = await startBrowser(broken.host, async () => statusOf([]), undefined, FAST);
      expect(!res.ok && /exited with code 1/.test(res.message)).toBe(true);
      const silent = await startBrowser(fakeHost().host, async () => statusOf([]), undefined, FAST);
      expect(silent.ok && silent.started && !silent.connected && !!silent.note).toBe(true);
    });
    await it('refuses a browser that is not on the list', async () => {
      const rec = createRecorder();
      registerTools(rec.server, { bridge: null });
      const param = rec.find('browser_start')?.inputSchema?.browser;
      expect(param?.safeParse('firefox').success).toBe(true);
      expect(param?.safeParse('/bin/sh').success).toBe(false);
      expect(Object.keys(rec.find('browser_start')?.inputSchema ?? {})).toStrictEqual(['browser']);
    });
  });
};

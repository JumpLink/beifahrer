import { describe, expect, it } from '@gjsify/unit';

import {
  DEFAULT_FEATURES,
  EMPTY_POLICY,
  accessCheck,
  accessFor,
  decide,
  hostsToRelease,
  toTabInfo,
  type AccessCheck,
  type AccessContext,
  type Policy,
} from '@beifahrer/core';

// ADR 0034: a tab the agent opened itself is a standing yes, but only where the person said nothing.
export default async () => {
  const url = 'https://news.example/a';
  const own: AccessContext = { now: 1_000, session: 's1', own: true };
  const rule = (r: Policy['origins'][string]): Policy => ({ origins: { 'https://news.example': r } });

  await describe('own tabs: the level', async () => {
    await it('is write without asking, for writes and scripts, on a site without a level', async () => {
      expect(accessFor(EMPTY_POLICY, url, own)).toStrictEqual({
        origin: 'https://news.example',
        level: 'write',
        source: 'own',
      });
      for (const m of ['tabs.open', 'page.read', 'page.click', 'page.evaluate'] as const)
        expect(decide(EMPTY_POLICY, m, url, own)).toStrictEqual({ allow: true, confirm: false });
    });
    await it('is nothing without the flag, and only a literal true is the flag', async () => {
      expect(decide(EMPTY_POLICY, 'page.read', url, { now: 1_000, session: 's1' }).allow).toBe(false);
      const odd = { now: 1_000, own: 'yes' } as unknown as AccessContext;
      expect(accessFor(EMPTY_POLICY, url, odd).level).toBe('none');
    });
    await it('leaves every level the person set alone', async () => {
      const blocked = decide(rule({ level: 'none' }), 'page.read', url, own);
      expect(!blocked.allow && !blocked.askable).toBe(true);
      expect(decide(rule({ level: 'read' }), 'page.click', url, own).allow).toBe(false);
      expect(decide(rule({ level: 'write' }), 'page.click', url, own)).toStrictEqual({
        allow: true,
        confirm: true,
      });
    });
    await it('keeps the other hosts of a blocked site shut, and only those', async () => {
      const policy: Policy = { origins: { 'https://mail.bank.example': { level: 'none' } } };
      const www = decide(policy, 'page.read', 'https://www.bank.example/', own);
      expect(!www.allow && !www.askable).toBe(true);
      // `bank.example` is the site here; without the switch the person can still be asked.
      const asked = decide(policy, 'page.read', 'https://www.bank.example/', { now: 1_000, session: 's1' });
      expect(!asked.allow && asked.askable).toBe(true);
      expect(decide(policy, 'page.read', url, own).allow).toBe(true);
      // No registrable domain: the host itself, on any port and scheme.
      for (const [set, other, near] of [
        ['http://192.168.1.1', 'https://192.168.1.1:8443/', 'http://192.168.1.2/'],
        ['http://[::1]:3000', 'http://[::1]:4000/', 'http://127.0.0.1:3000/'],
        ['http://localhost:3000', 'http://localhost:4000/', 'http://nas/'],
      ] as const) {
        const p: Policy = { origins: { [set]: { level: 'none' } } };
        expect(decide(p, 'page.read', other, own).allow).toBe(false);
        expect(decide(p, 'page.read', near, own).allow).toBe(true);
      }
      const read: Policy = { origins: { 'https://mail.bank.example': { level: 'read' } } };
      expect(decide(read, 'page.click', 'https://www.bank.example/', own).allow).toBe(true);
    });
    await it('reaches no page without a web origin and none the browser closes', async () => {
      for (const u of ['about:config', 'file:///etc/passwd', 'chrome://settings', undefined])
        expect(accessFor(EMPTY_POLICY, u, own).level).toBe('none');
      const store = accessFor(EMPTY_POLICY, 'https://addons.mozilla.org/', { ...own, family: 'firefox' });
      expect(store.level).toBe('none');
    });
    await it('still asks before a sign-in, an upload and a one-time code', async () => {
      for (const m of ['page.authRespond', 'page.upload', 'page.enterCode'] as const)
        expect(decide(EMPTY_POLICY, m, url, own)).toStrictEqual({ allow: true, confirm: true });
    });
  });

  await describe('own tabs: what the agent is told', async () => {
    await it('marks the tab, and only that one', async () => {
      const raw = { id: 1, windowId: 1, url, title: 'A' };
      const mine = toTabInfo(raw, EMPTY_POLICY, 1, own);
      expect(mine?.own).toBe(true);
      expect(mine?.url).toBe(url);
      const theirs = toTabInfo(raw, EMPTY_POLICY, 1, { now: 1_000, session: 's1' });
      expect(theirs?.own).toBeUndefined();
      expect(theirs?.url).toBeUndefined();
    });
    await it('names the own-tabs switch for closing one', async () => {
      const features = { ...DEFAULT_FEATURES, ownTabs: true };
      const check = accessCheck({
        features,
        policy: EMPTY_POLICY,
        ctx: own,
        method: 'tabs.close',
        url,
      }) as AccessCheck;
      expect(check.allowed).toBe(true);
      expect(check.feature).toBe('ownTabs');
    });
  });

  await describe('own tabs: the browser access', async () => {
    await it('is kept while the switch is on and given back after', async () => {
      const held = { wildcard: true, origins: [] };
      const pattern = (o: string) => o;
      expect(hostsToRelease(held, EMPTY_POLICY, [], 1_000, pattern, true).wildcard).toBe(false);
      expect(hostsToRelease(held, EMPTY_POLICY, [], 1_000, pattern, false).wildcard).toBe(true);
    });
  });
};

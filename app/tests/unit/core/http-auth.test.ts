import { describe, expect, it } from '@gjsify/unit';
import {
  ALWAYS_ASK,
  DEFAULT_FEATURES,
  FEATURE_OF,
  activityEntry,
  authRequiredMessage,
  challengeOf,
  decide,
  describeChallenge,
  parseAuthRespond,
  preflight,
  type Policy,
} from '@beifahrer/core';

const SECRET = 'hunter2-synthetic';
const facts = {
  url: 'https://files.example:8443/private/report.pdf?token=abc',
  realm: 'Staff area',
  scheme: 'Basic',
  isProxy: false,
  challenger: { host: 'files.example', port: 8443 },
};

// ADR 0033: a browser sign-in dialog the agent may cancel or, behind a switch, answer.
export default async () => {
  await describe('challengeOf', async () => {
    await it('keeps host, realm, scheme and origin, and no path or query', async () => {
      const c = challengeOf(facts, 1000)!;
      expect(c.origin).toBe('https://files.example:8443');
      expect(c.host).toBe('files.example:8443');
      expect(c.realm).toBe('Staff area');
      expect(c.scheme).toBe('basic');
      expect(JSON.stringify(c).includes('report.pdf')).toBe(false);
      expect(JSON.stringify(c).includes('token')).toBe(false);
    });
    await it('refuses what it cannot answer', async () => {
      expect(challengeOf({ ...facts, url: 'ftp://x.example/' }, 0)).toBe(null);
      expect(challengeOf({ ...facts, url: 'nonsense' }, 0)).toBe(null);
      expect(challengeOf({ ...facts, challenger: null }, 0)).toBe(null);
    });
    await it('is read back as host, realm, scheme, proxy and age', async () => {
      const c = challengeOf(facts, 1000)!;
      expect(describeChallenge(c, 4000)).toStrictEqual({
        host: 'files.example:8443',
        realm: 'Staff area',
        scheme: 'basic',
        isProxy: false,
        ageMs: 3000,
      });
      expect(authRequiredMessage(c).includes('page_auth_status')).toBe(true);
    });
  });

  await describe('parseAuthRespond', async () => {
    await it('takes a cancel and a complete login', async () => {
      expect(parseAuthRespond({ tabId: 1, action: 'cancel' })).toStrictEqual({ action: 'cancel' });
      expect(
        parseAuthRespond({ tabId: 1, action: 'login', username: 'ann', password: SECRET }),
      ).toStrictEqual({ action: 'login', username: 'ann', password: SECRET });
    });
    await it('refuses the rest, and no refusal repeats the password', async () => {
      const bad: unknown[] = [
        null,
        { action: 'login', username: 'ann' },
        { action: 'login', password: SECRET },
        { action: 'login', username: 'a:b', password: SECRET },
        { action: 'login', username: 'ann', password: SECRET.repeat(100) },
        { action: 'cancel', password: SECRET },
        { action: 'shout', password: SECRET },
        { action: 'login', username: 'ann', password: SECRET, extra: SECRET },
      ];
      for (const raw of bad) {
        const r = parseAuthRespond(raw);
        expect(typeof r).toBe('string');
        expect(String(r).includes(SECRET)).toBe(false);
      }
    });
  });

  await describe('the gate', async () => {
    const policy: Policy = {
      origins: {
        'https://files.example': { level: 'write', confirmWrites: false },
        'https://read.example': { level: 'read' },
      },
    };
    await it('is off by default and behind its own switch', async () => {
      expect(DEFAULT_FEATURES.httpAuth).toBe(false);
      expect(FEATURE_OF['page.authRespond']).toBe('httpAuth');
      expect(FEATURE_OF['page.authChallenge']).toBe('httpAuth');
      const off = preflight({ paused: false, features: DEFAULT_FEATURES }, 'page.authRespond');
      expect(off.allow).toBe(false);
    });
    await it('reads at read, answers at write, and confirms every login even when the site is quiet', async () => {
      expect(decide(policy, 'page.authChallenge', 'https://read.example/')).toStrictEqual({
        allow: true,
        confirm: false,
      });
      expect(decide(policy, 'page.authRespond', 'https://read.example/').allow).toBe(false);
      expect(ALWAYS_ASK.has('page.authRespond')).toBe(true);
      expect(decide(policy, 'page.authRespond', 'https://files.example/')).toStrictEqual({
        allow: true,
        confirm: true,
      });
    });
  });

  await describe('the activity log', async () => {
    await it('never holds the password or the user name', async () => {
      const entry = activityEntry({
        at: 1,
        method: 'page.authRespond',
        params: { tabId: 1, action: 'login', username: 'ann', password: SECRET },
        url: 'https://files.example/x',
      });
      const text = JSON.stringify(entry);
      expect(text.includes(SECRET)).toBe(false);
      expect(text.includes('ann')).toBe(false);
      expect(entry.host).toBe('files.example');
    });
  });
};

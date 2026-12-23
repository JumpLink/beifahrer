/**
 * The extension's own pages (popup, options, confirm), opened as the pages they are —
 * `chrome-extension://…` / `moz-extension://…` — in the browser the e2e already runs.
 *
 * What this proves: under the extension-page CSP (`script-src 'self'`, no eval) the shared `ui.js`
 * ran, `@gjsify/adwaita-web` defined its elements and injected its stylesheet, the elements
 * upgraded, and the static text was translated. A CSP block would leave every `adw-*` tag an
 * undefined, unstyled element with the page otherwise intact, which nothing else in the e2e sees.
 *
 * Neither browser lets a remote client simply navigate a tab to an extension page, so each opens
 * them from where the browser allows it: Chromium from the extension's own service worker
 * (`tabs.create`, over the DevTools endpoint), Firefox from the browser window over WebDriver
 * BiDi (chrome scope, `-remote-allow-system-access`). The tabs open in the background, so the
 * popup describes the fixture tab that stays active.
 *
 * BEIFAHRER_E2E_SCREENSHOTS=<dir> also writes Chromium screenshots of each page, light and dark,
 * and Firefox screenshots of each page at a wide and a narrow width (`<page>-firefox-<width>.png`),
 * which is where a layout that only Firefox gets wrong shows.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADW_ACCENT_BG_COLORS } from '@gjsify/adwaita-core';

const PAGES = ['popup', 'options', 'confirm'];
const WIDTH = { popup: 360, options: 800, confirm: 520 };
/** The confirm window opens on the request an E2E build holds for it (e2e-seed.ts). */
const HASH = { confirm: '#e2e-preview' };
/** Chromium screenshots at this device scale (BEIFAHRER_E2E_SCALE=2 for the docs images). */
const SHOT_SCALE = Number(process.env.BEIFAHRER_E2E_SCALE) || 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** What BEIFAHRER_DESKTOP_ACCENT=green (browsers.e2e.mjs) must paint, from adwaita-core's palette. */
const ACCENT_BG = ADW_ACCENT_BG_COLORS.green;
/** How long a page may take to paint it. A local read of what the background stored, so this is long. */
const ACCENT_BUDGET_MS = 10_000;

/** Evaluated in each page: what "the Adwaita UI came up" means. */
const PROBE = `JSON.stringify({
  defined: ['adw-switch-row', 'adw-preferences-group', 'gtk-button'].every((t) => !!customElements.get(t)),
  styled: !!document.getElementById('adwaita-web-style'),
  upgraded: !!document.querySelector('adw-switch-row .adw-row-text, adw-action-row .adw-row-text, adw-status-page:not([hidden]) *'),
  translated: !document.querySelector('[data-i18n]') || [...document.querySelectorAll('[data-i18n]')].every((e) => e.textContent.trim() !== ''),
  lang: document.documentElement.lang,
  accent: getComputedStyle(document.documentElement).getPropertyValue('--accent-bg-color').trim(),
  // What the page wrote ITSELF, which tells the two accent failures apart: nothing here means it never
  // applied one (nothing stored, or the read still outstanding), and a colour here that is not
  // \`accent\` means it applied a choice of its own, the browser's over the bridge's.
  inline: document.documentElement.style.getPropertyValue('--accent-bg-color').trim(),
  // The copy's house style, as the person sees it (scripts/locales.ts checks the catalogue).
  copy: !/[\u2013\u2014!\u201C\u201D\u201E]/.test(document.body.innerText),
  // Did the page's own script run to its end: its static parts, then its data-driven ones (0.1.18: the
  // script threw at load and left every one of these empty).
  hero: document.getElementById('hero-icon')?.getAttribute('src') ?? null,
  legal: [...document.querySelectorAll('.legal-links a')].map((a) => a.getAttribute('href')),
  // The diagram is on the options page only (ADR 0025 § 16): drawn there, absent from the popup.
  diagram: !!document.getElementById('diagram-host')?.querySelector('svg'),
  pauseRow: !!document.getElementById('pause-row')?.querySelector('.adw-row-text'),
  diagramHost: document.getElementById('diagram-host') !== null,
  groups: ['features', 'activity'].map((id) => document.getElementById(id)?.querySelectorAll('adw-switch-row, adw-action-row, .adw-row-text').length ?? null),
  words: document.body.innerText.split(/\\s+/).filter(Boolean).length,
})`;

function rpc(url) {
  const ws = new WebSocket(url);
  let n = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method) events.push(m);
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++n;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ send, events, close: () => ws.close() });
    ws.onerror = reject;
  });
}

function judge(check, browser, page, raw) {
  let r = {};
  try {
    r = JSON.parse(raw);
  } catch {
    /* reported below */
  }
  check(
    browser,
    `${page}.html: Adwaita elements defined, styled and upgraded under the extension CSP`,
    r.defined && r.styled && r.upgraded,
    raw,
  );
  check(browser, `${page}.html: static text translated`, r.translated && !!r.lang, raw);
  check(browser, `${page}.html: follows the desktop accent the bridge reported`, r.accent === ACCENT_BG, raw);
  if (page !== 'confirm')
    check(browser, `${page}.html: hero is the colour app icon`, r.hero === '/icons/active-48.png', raw);
  if (page === 'options') {
    check(
      browser,
      'options.html: legal links carry an https href',
      r.legal?.length === 2 &&
        r.legal.every((h) => /^https:\/\/jumplink\.eu\/beifahrer\/(de|en)\//.test(h ?? '')),
      raw,
    );
    check(
      browser,
      'options.html: features and activity are rendered',
      r.groups?.[0] > 0 && r.groups?.[1] > 0,
      raw,
    );
  }
  if (page === 'options') {
    check(browser, 'options.html: the connection diagram is drawn', r.diagram === true, raw);
    check(browser, 'options.html: the pause row is drawn beside the diagram', r.pauseRow === true, raw);
  }
  if (page === 'popup') check(browser, 'popup.html: has no connection diagram', r.diagramHost === false, raw);
  check(
    browser,
    `${page}.html: no dash, "!" or curly quote in the visible text (${r.words} words)`,
    r.copy,
    raw,
  );
}

/** One `Runtime.evaluate` of the probe: what the page says about itself, as raw JSON. */
const chromiumProbe = (c) =>
  c
    .send('Runtime.evaluate', { expression: PROBE, returnByValue: true })
    .then((res) => res.result?.result?.value ?? JSON.stringify(res));

/**
 * The page's own answer, asked again until it carries the accent the bridge reported.
 *
 * The accent is not there when a page loads: `followAccent` (extension/src/accent.ts) writes it after
 * an async read of what the background stored from the bridge's welcome, so it lands some time after
 * the document did. A fixed sleep after `Page.reload` is a race with that, and the check that lost it
 * could not tell the two failures apart — the page painted Chromium's own blue, and the run said "the
 * bridge reported nothing" (issue #52). So the wait is on the CONDITION, and the LAST answer is what
 * the checks judge when it never comes: late and never are different bugs.
 *
 * One `started` outside the loop, and nothing in the body touches the clock again — a deadline that
 * re-reads `Date.now()` in its own update measures the gap between rounds, not the budget.
 *
 * On the options page the diagram's artwork is the same kind of late arrival: it is spliced in once
 * the status is read, and a Firefox run once probed the page between accent and artwork (the
 * screenshot of that same run showed the diagram). So there the wait is on both.
 */
async function readUntilAccent(read, page) {
  const started = Date.now();
  let last = '';
  for (;;) {
    try {
      last = await read();
    } catch (err) {
      // A document that is still being replaced answers nothing; that is a "not yet", not a crash.
      last = `the page did not answer: ${String(err?.message ?? err).slice(0, 200)}`;
    }
    let accent = '';
    let drawn = page !== 'options';
    try {
      const r = JSON.parse(last);
      accent = r.accent;
      drawn ||= r.diagram === true;
    } catch {
      /* not JSON: judge reports it */
    }
    const waitedMs = Date.now() - started;
    if (accent === ACCENT_BG && drawn) return { raw: last, waitedMs, ok: true };
    if (waitedMs >= ACCENT_BUDGET_MS) return { raw: last, waitedMs, ok: false };
    await sleep(250);
  }
}

/**
 * Wait for the document the RELOAD created: a new execution context, so a probe cannot answer out
 * of the document being replaced — which would be the previous load's, and would pass for this one's.
 */
async function reloaded(c, known, budgetMs = 10_000) {
  const fresh = (e) => e.method === 'Runtime.executionContextCreated' && !known.has(e.params?.context?.id);
  const started = Date.now();
  while (Date.now() - started < budgetMs) {
    if (c.events.some(fresh)) return true;
    await sleep(100);
  }
  return false;
}

/** The contexts this target had before the reload, so `reloaded` can tell a new one from them. */
const contextIds = (c) =>
  new Set(
    c.events.filter((e) => e.method === 'Runtime.executionContextCreated').map((e) => e.params?.context?.id),
  );

/**
 * What the BACKGROUND had stored, asked of the service worker, so a page that paints the browser's
 * own accent says which of the two failures it was: a bridge that reported no desktop accent (nothing
 * stored), or a page that never read what one did report (the accent is stored and nobody painted it).
 */
async function storedAccent(worker) {
  const res = await worker
    .send('Runtime.evaluate', {
      expression:
        "chrome.storage.local.get('desktopAccent').then((s) => JSON.stringify(s.desktopAccent ?? null))",
      awaitPromise: true,
      returnByValue: true,
    })
    .catch((err) => ({ nothing: String(err?.message ?? err) }));
  return res.nothing ?? res.result?.result?.value ?? 'no answer';
}

/** The beifahrer service worker over DevTools, or null: the one whose manifest has a default_locale. */
async function findWorker(check, devtoolsPort) {
  const list = () => fetch(`http://127.0.0.1:${devtoolsPort}/json/list`).then((r) => r.json());
  // Component extensions (Chromium ships a few, some with a `background.js` too) have no default_locale.
  let worker = null;
  for (const t of (await list()).filter((x) => x.type === 'service_worker')) {
    const c = await rpc(t.webSocketDebuggerUrl);
    const res = await c.send('Runtime.evaluate', {
      expression: 'chrome.runtime.getManifest().default_locale ?? null',
      returnByValue: true,
    });
    if (res.result?.result?.value === 'en') worker = { target: t, c };
    else c.close();
  }
  check('chromium', 'ui: the extension service worker is reachable', worker !== null);
  return worker;
}

/** Chromium: over the DevTools endpoint the e2e already opened. */
export async function chromiumPages(check, devtoolsPort, shotsDir) {
  const list = () => fetch(`http://127.0.0.1:${devtoolsPort}/json/list`).then((r) => r.json());
  const worker = await findWorker(check, devtoolsPort);
  if (!worker) return;
  // Not `new URL(…).origin`: for a non-special scheme like chrome-extension: that is "null".
  const base = /^chrome-extension:\/\/[a-p]{32}/.exec(worker.target.url)?.[0];
  for (const page of PAGES) {
    const url = `${base}/${page}.html${HASH[page] ?? ''}`;
    const opened = await worker.c.send('Runtime.evaluate', {
      expression: `chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then(() => 'ok')`,
      awaitPromise: true,
      returnByValue: true,
    });
    let target;
    for (let i = 0; i < 40 && !target; i++) {
      await sleep(250);
      target = (await list()).find((t) => t.type === 'page' && t.url === url);
    }
    if (!target) {
      check('chromium', `${page}.html opens`, false, JSON.stringify(opened.result).slice(0, 300));
      continue;
    }
    const c = await rpc(target.webSocketDebuggerUrl);
    await c.send('Runtime.enable');
    await c.send('Log.enable');
    await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH[page],
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // Reload with the listeners on, so a CSP report or an exception during load is seen.
    const before = contextIds(c);
    await c.send('Page.reload');
    await reloaded(c, before);
    const { raw, waitedMs, ok } = await readUntilAccent(() => chromiumProbe(c), page);
    // Only when it actually raced: how long the accent took is the whole story of issue #52.
    if (waitedMs > 500)
      console.log(`  · [chromium] ${page}.html: the accent landed after ${waitedMs} ms, not before`);
    judge(
      check,
      'chromium',
      page,
      ok ? raw : `${raw} | the background has stored: ${await storedAccent(worker.c)}`,
    );
    const problems = c.events
      .filter(
        (e) =>
          e.method === 'Runtime.exceptionThrown' ||
          (e.method === 'Log.entryAdded' && /Content Security Policy|Refused to/i.test(e.params.entry.text)),
      )
      .map((e) => JSON.stringify(e.params).slice(0, 200));
    check(
      'chromium',
      `${page}.html: no exception or CSP report while loading`,
      problems.length === 0,
      problems.join(' | '),
    );
    if (shotsDir) await screenshots(c, page, shotsDir);
    c.close();
    await worker.c.send('Runtime.evaluate', {
      expression: `chrome.tabs.query({ url: ${JSON.stringify(`${base}/${page}.html*`)} }).then((t) => chrome.tabs.remove(t.map((x) => x.id)))`,
      awaitPromise: true,
    });
  }
  if (shotsDir) await authShots(worker, base, list, shotsDir);
  worker.c.close();
}

async function screenshots(c, page, dir, { width = WIDTH[page], name = page, clipTo } = {}) {
  for (const scheme of ['light', 'dark']) {
    await c.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
    await sleep(300);
    const height = (
      await c.send('Runtime.evaluate', {
        returnByValue: true,
        expression:
          "Math.ceil(Math.max(...[...document.querySelectorAll('main, adw-status-page:not([hidden])')].map((e) => e.getBoundingClientRect().bottom)))",
      })
    ).result.result.value;
    await c.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: SHOT_SCALE,
      mobile: false,
    });
    await sleep(200);
    // A crop is of one element, with a little air around it.
    let clip = { x: 0, y: 0, width, height, scale: 1 };
    if (clipTo) {
      const r = (
        await c.send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => { const b = document.querySelector(${JSON.stringify(clipTo)}).getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })()`,
        })
      ).result.result.value;
      clip = {
        x: Math.max(0, r.x - 12),
        y: Math.max(0, r.y - 12),
        width: Math.min(width, r.width + 24),
        height: r.height + 24,
        scale: 1,
      };
    }
    const shot = await c.send('Page.captureScreenshot', { format: 'png', clip });
    writeFileSync(join(dir, `${name}-${scheme}.png`), Buffer.from(shot.result.data, 'base64'));
  }
}

/**
 * The two pictures of the sign-in feature (ADR 0033) at phone width: its switch row in the options
 * and its confirmation window, light and dark. Only when BEIFAHRER_E2E_SCREENSHOTS is set.
 */
async function authShots(worker, base, list, shotsDir) {
  const shoot = async (hash, page, name, clipTo) => {
    const url = `${base}/${page}.html${hash}`;
    await worker.c.send('Runtime.evaluate', {
      expression: `chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then(() => 'ok')`,
      awaitPromise: true,
      returnByValue: true,
    });
    let target;
    for (let i = 0; i < 40 && !target; i++) {
      await sleep(250);
      target = (await list()).find((t) => t.type === 'page' && t.url === url);
    }
    if (!target) return;
    const c = await rpc(target.webSocketDebuggerUrl);
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 900,
      deviceScaleFactor: SHOT_SCALE,
      mobile: false,
    });
    const before = contextIds(c);
    await c.send('Page.reload');
    await reloaded(c, before);
    await sleep(1_500);
    await screenshots(c, page, shotsDir, { width: 390, name, clipTo });
    c.close();
    await worker.c.send('Runtime.evaluate', {
      expression: `chrome.tabs.query({ url: ${JSON.stringify(`${base}/${page}.html*`)} }).then((t) => chrome.tabs.remove(t.map((x) => x.id)))`,
      awaitPromise: true,
    });
  };
  await shoot('', 'options', 'httpauth-switch', '[data-feature="httpAuth"]');
  await shoot('#e2e-preview-auth', 'confirm', 'httpauth-confirm');
}

/**
 * ADR 0034 as the person meets it: the popup on a tab the agent opened says so and "Take over" ends
 * it, and the options switch, turned on, goes back and shows its warning instead of storing anything.
 * Run last: turning the switch off is what makes the agent's tabs ordinary ones.
 */
export async function chromiumOwnTabs(check, devtoolsPort, shotsDir, windowId) {
  const worker = await findWorker(check, devtoolsPort);
  if (!worker) return;
  // Not `.origin`: Node answers "null" for a scheme it does not know.
  const base = `chrome-extension://${new URL(worker.target.url).host}`;
  const list = () => fetch(`http://127.0.0.1:${devtoolsPort}/json/list`).then((r) => r.json());
  const open = async (page) => {
    const url = `${base}/${page}.html`;
    await worker.c.send('Runtime.evaluate', {
      expression: `chrome.tabs.create({ url: ${JSON.stringify(url)}, windowId: ${windowId}, active: false }).then(() => 'ok')`,
      awaitPromise: true,
    });
    let target;
    for (let i = 0; i < 40 && !target; i++) {
      await sleep(250);
      target = (await list()).find((t) => t.type === 'page' && t.url === url);
    }
    if (!target) return null;
    const c = await rpc(target.webSocketDebuggerUrl);
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await sleep(1_500);
    return c;
  };
  const ask = async (c, expression) =>
    (await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result
      ?.value;
  const later = (ms) => `await new Promise((r) => setTimeout(r, ${ms}));`;

  const popup = await open('popup');
  check('chromium', 'own tabs: popup.html opens', popup !== null);
  if (popup) {
    const shown = await ask(popup, "document.getElementById('own-tab').hidden === false");
    if (shotsDir) await screenshots(popup, 'popup', shotsDir, { width: 390, name: 'popup-own-tab' });
    const released = await ask(
      popup,
      `(async () => { document.getElementById('own-tab-release').click(); ${later(500)} return document.getElementById('own-tab').hidden; })()`,
    );
    check(
      'chromium',
      'own tabs: the popup names the tab and Take over ends it',
      shown === true && released === true,
      JSON.stringify({ shown, released }),
    );
    popup.close();
  }
  const options = await open('options');
  check('chromium', 'own tabs: options.html opens', options !== null);
  if (options) {
    const raw = await ask(
      options,
      `(async () => {
        const row = document.querySelector('[data-feature="ownTabs"]');
        const stored = async () => (await chrome.storage.local.get('features')).features.ownTabs;
        const before = await stored();
        row.active = false; ${later(500)}
        const off = await stored();
        row.active = true; ${later(500)}
        return JSON.stringify({ before, off, after: await stored(), row: row.active,
          warned: document.getElementById('own-warning').hidden === false });
      })()`,
    );
    check(
      'chromium',
      'own tabs: switching on warns first and stores nothing',
      raw === JSON.stringify({ before: true, off: false, after: false, row: false, warned: true }),
      String(raw),
    );
    if (shotsDir)
      await screenshots(options, 'options', shotsDir, {
        width: 390,
        name: 'options-own-tabs',
        clipTo: '#own-warning',
      });
    options.close();
  }
  worker.c.close();
}

/**
 * A page the browser closes to every extension, as the person meets it: the active tab is on the
 * Chrome Web Store and the policy holds a rule for that origin (the e2e build seeds it). The page
 * need not load (the e2e has no network); the tab's URL is all the popup reads.
 *
 * Proves the popup says so instead of offering a level, and the options page shows the stored
 * rule as a closed row with Remove, which forgets it.
 */
export async function chromiumRestricted(check, devtoolsPort, shotsDir, fixtureOrigin, storeUrl) {
  const list = () => fetch(`http://127.0.0.1:${devtoolsPort}/json/list`).then((r) => r.json());
  const worker = await findWorker(check, devtoolsPort);
  if (!worker) return;
  const base = /^chrome-extension:\/\/[a-p]{32}/.exec(worker.target.url)?.[0];
  const inWorker = async (expression) =>
    (await worker.c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result
      ?.result?.value;
  const storeOrigin = new URL(storeUrl).origin;

  await inWorker(
    `chrome.tabs.query({ url: ${JSON.stringify(`${fixtureOrigin}/*`)} }).then((t) => chrome.tabs.update(t[0].id, { url: ${JSON.stringify(storeUrl)}, active: true })).then(() => 'ok')`,
  );
  let active = '';
  for (let i = 0; i < 40 && !active.startsWith(storeOrigin); i++) {
    await sleep(250);
    active =
      (await inWorker(
        "chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((t) => t[0]?.url ?? '')",
      )) ?? '';
  }
  check(
    'chromium',
    'restricted: the active tab is on the closed site',
    active.startsWith(storeOrigin),
    active,
  );

  const open = async (page) => {
    const url = `${base}/${page}.html`;
    await inWorker(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then(() => 'ok')`);
    let target;
    for (let i = 0; i < 40 && !target; i++) {
      await sleep(250);
      target = (await list()).find((t) => t.type === 'page' && t.url === url);
    }
    if (!target) return null;
    const c = await rpc(target.webSocketDebuggerUrl);
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const before = contextIds(c);
    await c.send('Page.reload');
    await reloaded(c, before);
    return c;
  };
  const ask = async (c, expression, done) => {
    let last = '';
    for (let i = 0; i < 40; i++) {
      last =
        (await c.send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value ?? '';
      if (done(last)) break;
      await sleep(250);
    }
    return last;
  };
  const close = (page) =>
    inWorker(
      `chrome.tabs.query({ url: ${JSON.stringify(`${base}/${page}.html*`)} }).then((t) => chrome.tabs.remove(t.map((x) => x.id)))`,
    );

  const popup = await open('popup');
  check('chromium', 'restricted: popup.html opens', popup !== null);
  if (popup) {
    const raw = await ask(
      popup,
      `JSON.stringify({ note: document.getElementById('site-restricted')?.hidden === false, noteText: document.getElementById('site-restricted')?.getAttribute('title') ?? '', levelsHidden: document.getElementById('levels')?.hidden === true })`,
      (v) => v.includes('"note":true'),
    );
    const r = JSON.parse(raw || '{}');
    check(
      'chromium',
      'restricted: popup shows the reason and hides the level choice',
      r.note === true && r.levelsHidden === true && r.noteText.length > 0,
      raw,
    );
    if (shotsDir) await screenshots(popup, 'popup', shotsDir, { width: 390, name: 'popup-restricted' });
    popup.close();
    await close('popup');
  }

  const options = await open('options');
  check('chromium', 'restricted: options.html opens', options !== null);
  if (options) {
    const rows = `JSON.stringify({ rows: [...document.querySelectorAll('#sites [data-restricted]')].map((e) => e.getAttribute('data-restricted')), subtitle: document.querySelector('#sites [data-restricted]')?.getAttribute('subtitle') ?? '', combos: [...document.querySelectorAll('#sites adw-combo-row')].filter((e) => e.getAttribute('title') === ${JSON.stringify(storeOrigin)}).length })`;
    const raw = await ask(options, rows, (v) => v.includes(storeOrigin));
    const r = JSON.parse(raw || '{}');
    check(
      'chromium',
      'restricted: options shows the stored rule as a closed row without a level',
      r.rows?.length === 1 && r.rows[0] === storeOrigin && r.subtitle.length > 0 && r.combos === 0,
      raw,
    );
    if (shotsDir)
      await screenshots(options, 'options', shotsDir, {
        width: 390,
        name: 'options-restricted',
        clipTo: '#sites',
      });
    await options.send('Runtime.evaluate', {
      expression: "document.querySelector('#sites [data-restricted] gtk-button').click()",
    });
    const after = await ask(options, rows, (v) => !v.includes(storeOrigin));
    const stored = await inWorker(
      "chrome.storage.local.get('policy').then((s) => JSON.stringify(s.policy ?? null))",
    );
    check(
      'chromium',
      'restricted: Remove deletes the rule from the row and from storage',
      !after.includes(storeOrigin) && !String(stored).includes(storeOrigin),
      `${after} | ${stored}`,
    );
    options.close();
    await close('options');
  }
  worker.c.close();
}

const FIREFOX_WIDTHS = { popup: [360], options: [1280, 400], confirm: [520] };

/**
 * BiDi's captureScreenshot refuses an extension page ("browsing contexts in privileged scope"), so
 * the browser window draws the tab itself: select it, size the window, `drawSnapshot` of the
 * page's window global, PNG through a canvas.
 */
async function firefoxShots(evalIn, win, url, page, dir) {
  for (const width of FIREFOX_WIDTHS[page]) {
    const data = await evalIn(
      win,
      `(async () => {
        const tab = gBrowser.tabs.find((t) => t.linkedBrowser.currentURI.spec === ${JSON.stringify(url)});
        if (!tab) return 'no tab';
        gBrowser.selectedTab = tab;
        window.resizeTo(${width}, 900);
        await new Promise((r) => setTimeout(r, 600));
        const bmp = await tab.linkedBrowser.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, 'white');
        const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
        return canvas.toDataURL('image/png');
      })()`,
    );
    if (typeof data === 'string' && data.startsWith('data:image/png;base64,'))
      writeFileSync(
        join(dir, `${page}-firefox-${width}.png`),
        Buffer.from(data.slice('data:image/png;base64,'.length), 'base64'),
      );
    else console.error(`firefox screenshot of ${page} at ${width}px failed: ${String(data).slice(0, 300)}`);
  }
}

/** Firefox: over WebDriver BiDi on `bidiPort` (launch passes --remote-debugging-port). */
export async function firefoxPages(check, bidiPort, shotsDir) {
  let c = null;
  for (let i = 0; i < 40 && !c; i++) {
    c = await rpc(`ws://127.0.0.1:${bidiPort}/session`).catch(() => null);
    if (!c) await sleep(500);
  }
  check('firefox', 'ui: WebDriver BiDi is reachable', c !== null);
  if (!c) return;
  try {
    await c.send('session.new', { capabilities: {} });
    const chromeTree = await c.send('browsingContext.getTree', { 'moz:scope': 'chrome' });
    const win = chromeTree.result?.contexts?.[0]?.context;
    const evalIn = async (context, expression) =>
      (await c.send('script.evaluate', { target: { context }, expression, awaitPromise: true })).result
        ?.result?.value;
    const host = await evalIn(
      win,
      "WebExtensionPolicy.getByID('beifahrer@jumplink.eu')?.mozExtensionHostname ?? ''",
    );
    let seen = '';
    if (!host) {
      const raw = await c.send('script.evaluate', {
        target: { context: win },
        awaitPromise: true,
        expression:
          'JSON.stringify({ version: Services.appinfo.version, policies: WebExtensionPolicy.getActiveExtensions().map((p) => ({ id: p.id, host: p.mozExtensionHostname, active: p.active })) })',
      });
      seen = JSON.stringify({ chromeTree, evaluated: raw });
    }
    check('firefox', 'ui: the extension is installed', !!host, host ? String(host) : seen);
    if (!host) return;
    for (const page of PAGES) {
      const url = `moz-extension://${host}/${page}.html${HASH[page] ?? ''}`;
      // A background tab, opened by the browser itself: the same principal a click would use.
      await evalIn(
        win,
        `gBrowser.addTab(${JSON.stringify(url)}, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), inBackground: true }) && 1`,
      );
      let context;
      for (let i = 0; i < 40 && !context; i++) {
        await sleep(250);
        const tree = await c.send('browsingContext.getTree', {});
        context = tree.result?.contexts?.find((x) => x.url === url)?.context;
      }
      if (!context) {
        check('firefox', `${page}.html opens`, false);
        continue;
      }
      // The same race as Chromium's, and the same wait on the CONDITION rather than a fixed delay:
      // the accent is written after an async read, not while the document loads.
      const { raw, waitedMs } = await readUntilAccent(() => evalIn(context, PROBE), page);
      if (waitedMs > 500)
        console.log(`  · [firefox] ${page}.html: the accent landed after ${waitedMs} ms, not before`);
      judge(check, 'firefox', page, String(raw));
      if (shotsDir) await firefoxShots(evalIn, win, url, page, shotsDir);
      await c.send('browsingContext.close', { context });
    }
  } finally {
    await c.send('session.end').catch(() => undefined);
    c.close();
  }
}

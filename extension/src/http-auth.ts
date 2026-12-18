/**
 * The browser's own sign-in dialog (HTTP Basic or Digest), held back so an agent can answer it
 * (ADR 0033).
 *
 * That dialog is no page: nothing in the DOM, no ref, nothing a content script can click. The only
 * place an extension sees it is `webRequest.onAuthRequired`, and the only way to answer is to hold
 * the request there until something is decided. Three things about how this is built:
 *
 * - **The listener is registered at load, and does nothing while the feature is off.** Like the
 *   request log (network.ts): a listener added later is not reliably delivered, and an MV3 worker
 *   that sleeps and wakes has to find it again. While `features.httpAuth` is off, every challenge
 *   is answered `{}` at once, so the browser's dialog appears exactly as it would without us.
 * - **A held request never outlives the agent's interest.** After `AUTH_HOLD_MS` without an answer
 *   the listener returns `{}` and the native dialog takes over; the person's own login is never
 *   swallowed. The clock stops only while the person's confirmation window is open, because that
 *   window can take two minutes and must not lose the request under their hands.
 * - **`asyncBlocking`, not `blocking`.** It is the one form both engines take (Chromium 120+,
 *   Firefox 128+): Chromium MV3 has no promise return, and no `webRequestBlocking`. It needs
 *   `webRequestAuthProvider` on Chromium and `webRequestBlocking` on Firefox MV2, both optional
 *   and asked for with the feature switch (manifest.ts, options page).
 *
 * The password passes through `login` as a function argument into the browser's callback. It is
 * stored nowhere, not even in the `Held` record, and no function here returns or logs it.
 */

import { browser } from '@wxt-dev/browser';
import { AUTH_HOLD_MS, challengeOf, isTabId, type AuthChallenge, type AuthFacts } from '@beifahrer/core';

import { loadSettings } from './settings.ts';

interface BlockingResponse {
  cancel?: boolean;
  authCredentials?: { username: string; password: string };
}

interface Held {
  challenge: AuthChallenge;
  requestId: string;
  settle: (response: BlockingResponse) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** One open challenge per tab: a tab shows one dialog at a time. */
const held = new Map<number, Held>();

interface AuthApi {
  onAuthRequired: {
    addListener(
      fn: (details: Record<string, unknown>, callback?: (r: BlockingResponse) => void) => void,
      filter: unknown,
      extra: string[],
    ): void;
  };
  onCompleted: { addListener(fn: (details: Record<string, unknown>) => void, filter: unknown): void };
  onErrorOccurred: { addListener(fn: (details: Record<string, unknown>) => void, filter: unknown): void };
}

function api(): AuthApi | null {
  const w = (browser as unknown as { webRequest?: Partial<AuthApi> }).webRequest;
  return w && w.onAuthRequired && w.onCompleted && w.onErrorOccurred ? (w as AuthApi) : null;
}

/** Can this browser hold a sign-in dialog at all? Safari has no such API. */
export function httpAuthAvailable(): boolean {
  return api() !== null;
}

function release(tabId: number, response: BlockingResponse = {}): void {
  const entry = held.get(tabId);
  if (!entry) return;
  held.delete(tabId);
  clearTimeout(entry.timer);
  entry.settle(response);
}

function arm(tabId: number, entry: Held): void {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => release(tabId), AUTH_HOLD_MS);
}

async function onAuth(details: Record<string, unknown>): Promise<BlockingResponse> {
  const { features } = await loadSettings();
  if (features.httpAuth !== true) return {};
  const tabId = details.tabId;
  if (!isTabId(tabId)) return {};
  const challenge = challengeOf(details as AuthFacts, Date.now());
  if (!challenge) return {};
  // A second challenge on the tab (a retry after a wrong password, or another frame) replaces the
  // first: the first is handed back to the browser, whose dialog then shows for the person.
  release(tabId);
  return new Promise<BlockingResponse>((resolve) => {
    const entry: Held = {
      challenge,
      requestId: String(details.requestId ?? ''),
      settle: resolve,
      timer: undefined,
    };
    held.set(tabId, entry);
    arm(tabId, entry);
  });
}

let attached = false;

/**
 * Attach the listeners at load, and again when the browser grants a permission later. A blocking
 * listener needs the auth permission on top of `webRequest` (which the request log may have
 * granted alone), and Chromium THROWS at `addListener` without it: unguarded, that would take the
 * whole background script down. A no-op where the browser has no such API at all (Safari).
 */
export function installHttpAuth(): void {
  browser.tabs.onRemoved.addListener((tabId: number) => release(tabId));
  attach();
  browser.permissions?.onAdded?.addListener(() => attach());
}

function attach(): void {
  const w = api();
  if (!w || attached) return;
  try {
    w.onAuthRequired.addListener(
      (details, callback) => {
        void onAuth(details).then((response) => callback?.(response));
      },
      { urls: ['http://*/*', 'https://*/*'] },
      ['asyncBlocking'],
    );
  } catch {
    return;
  }
  attached = true;
  // A request that ended (the person cancelled the navigation, the server hung up) leaves nothing to answer.
  const done = (details: Record<string, unknown>) => {
    const tabId = details.tabId;
    if (!isTabId(tabId)) return;
    const entry = held.get(tabId);
    if (entry && entry.requestId === String(details.requestId ?? '')) release(tabId);
  };
  w.onCompleted.addListener(done, { urls: ['http://*/*', 'https://*/*'] });
  w.onErrorOccurred.addListener(done, { urls: ['http://*/*', 'https://*/*'] });
}

/** The challenge the tab is waiting on, or null. Never a credential: there is none to give. */
export function challengeFor(tabId: number): AuthChallenge | null {
  return held.get(tabId)?.challenge ?? null;
}

/** Stop the clock while the person decides; returns the way back if they say no. */
export function pauseHold(tabId: number): boolean {
  const entry = held.get(tabId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  entry.timer = undefined;
  return true;
}

/** Give the dialog back to the browser: the person sees it as they would have without Beifahrer. */
export function handBack(tabId: number): void {
  release(tabId);
}

/** Cancel the request: the browser shows the page's 401 body, no dialog, no login. */
export function cancelAuth(tabId: number): boolean {
  const entry = held.get(tabId);
  if (!entry) return false;
  release(tabId, { cancel: true });
  return true;
}

/**
 * Hand the credentials to the browser. The only function that holds a password, and only as the
 * argument it passes on. False when the dialog is gone (the hold ran out or the request ended).
 */
export function loginAuth(tabId: number, username: string, password: string): boolean {
  const entry = held.get(tabId);
  if (!entry) return false;
  release(tabId, { authCredentials: { username, password } });
  return true;
}

/**
 * Which tabs an agent session opened itself (ADR 0034). With the person's switch `ownTabs` on, those
 * are the tabs the session may use without asking; every other tab keeps the ordinary policy.
 *
 * In memory on purpose. A session is named by the extension's own id for its connection, which does
 * not outlive the background either, so a stored record could only name sessions that are gone.
 * Whatever is lost here falls back to the policy: forgetting a tab can only narrow access.
 *
 * A tab gets in here in two ways, and the person opening one is neither of them: Beifahrer opened it
 * for the session, or a page in an own tab opened it while the session's own action ran there.
 */

import { browser } from '@wxt-dev/browser';
import { resolveMethod, type Method } from '@beifahrer/core';

export const OWN_TAB_MESSAGE = 'own-tab';

const owners = new Map<number, string>();

export function claimTab(tabId: number | undefined, sessionId: string | undefined): void {
  if (tabId !== undefined && sessionId !== undefined) owners.set(tabId, sessionId);
}

export function ownsTab(tabId: unknown, sessionId: string | undefined): boolean {
  return typeof tabId === 'number' && sessionId !== undefined && owners.get(tabId) === sessionId;
}

/** The session's connection closed: its tabs are ordinary tabs again. */
export function releaseSession(sessionId: string): void {
  for (const [tabId, owner] of owners) if (owner === sessionId) owners.delete(tabId);
}

/** Methods whose page is a tab that does not exist yet, and that will be the session's own. */
const OPENS_A_TAB: ReadonlySet<Method> = new Set<Method>(['tabs.open', 'windows.create']);

/** Whether the call opens a tab, or asks `access.check` about one that would: no existing tab decides. */
export function opensOwnTab(method: Method, params: unknown): boolean {
  if (method !== 'access.check') return OPENS_A_TAB.has(method);
  const asked = resolveMethod((params as { method?: unknown } | null)?.method);
  return asked !== null && OPENS_A_TAB.has(asked);
}

/**
 * Whether everything this call names is the session's own. The caller has checked the switch. For a
 * call about one tab this is the answer at the START; `accessOf` asks the record again at each gate,
 * so "Take over" counts for a call that is still running.
 *
 * Fail closed: a call about several tabs is own only when all of them are, and a call that names no
 * tab at all is not.
 */
export async function isOwnCall(
  method: Method,
  params: unknown,
  sessionId: string | undefined,
): Promise<boolean> {
  if (sessionId === undefined) return false;
  if (opensOwnTab(method, params)) return true;
  const p = (params ?? {}) as { tabId?: unknown; tabIds?: unknown; windowId?: unknown };
  if (method === 'tabs.close') {
    if (Array.isArray(p.tabIds) && p.windowId === undefined)
      return p.tabIds.length > 0 && p.tabIds.every((id) => ownsTab(id, sessionId));
    if (typeof p.windowId !== 'number' || p.tabIds !== undefined) return false;
    const tabs = await browser.tabs.query({ windowId: p.windowId }).catch(() => []);
    return tabs.length > 0 && tabs.every((t) => ownsTab(t.id, sessionId));
  }
  return ownsTab(p.tabId, sessionId);
}

/** A tab the PERSON opens looks like this first; Chromium names the current tab as its opener. */
const BLANK_START = /^(chrome|edge|brave|about):(\/\/)?(newtab|new-tab-page|home|privatebrowsing)/;

/**
 * While the session acts in its own tab, the tabs that page opens are its own too: a link with
 * `target="_blank"` is the same visit going on in another tab. Only while the action runs, so a tab
 * the person opens from there later is theirs. Returns the function that stops it.
 */
export function adoptOpenedTabs(openerId: number, sessionId: string): () => void {
  const onCreated = (tab: { id?: number; openerTabId?: number; url?: string; pendingUrl?: string }): void => {
    if (tab.openerTabId !== openerId || BLANK_START.test(tab.pendingUrl || tab.url || '')) return;
    // Taken over while the action ran: what the page opens now belongs to the person, like the page.
    if (ownsTab(openerId, sessionId)) claimTab(tab.id, sessionId);
  };
  browser.tabs.onCreated.addListener(onCreated);
  return () => browser.tabs.onCreated.removeListener(onCreated);
}

/** The popup's side: is this tab an agent's, and "Take over", which gives it back to the policy. */
export function handleOwnTabMessage(message: unknown): Promise<boolean> {
  const m = message as { op?: unknown; tabId?: unknown };
  if (typeof m.tabId !== 'number') return Promise.resolve(false);
  if (m.op === 'release') return Promise.resolve(owners.delete(m.tabId));
  return Promise.resolve(m.op === 'get' && owners.has(m.tabId));
}

/** Registered synchronously, like every listener of the background (MV3 wake-up). */
export function installOwnTabs(): void {
  browser.tabs.onRemoved.addListener((tabId) => void owners.delete(tabId));
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.features) return;
    // Off is over, and on starts with no tab: a call that was running while the person switched it off
    // may have claimed one after the clearing.
    const was = (changes.features.oldValue as { ownTabs?: unknown } | undefined)?.ownTabs === true;
    const is = (changes.features.newValue as { ownTabs?: unknown } | undefined)?.ownTabs === true;
    if (!is || !was) owners.clear();
  });
}

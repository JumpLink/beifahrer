import { browser } from '@wxt-dev/browser';
import type { Gtk } from '@gjsify/adwaita-web';
import type { AccessScope, ConfirmRequest } from '../../src/confirm.ts';
import { t } from '../../src/i18n.ts';
import { reportPageScheme } from '../../src/scheme.ts';
import { originPattern } from '../../src/settings.ts';

// Reports this page's own, always-current colour scheme to the background (scheme.ts): a fresh
// page never goes stale the way Safari's long-lived background page can.
reportPageScheme();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const id = location.hash.slice(1);

async function main(): Promise<void> {
  const req = (await browser.runtime.sendMessage({ type: 'confirm:get', id })) as ConfirmRequest | null;
  if (!req) {
    $('ask').hidden = true;
    $('gone').hidden = false;
    return;
  }
  $('where').setAttribute('subtitle', req.origin);
  if (req.action === 'access') return askAccess(req);
  if (req.action === 'script') return askScript(req);
  if (req.action === 'httpAuth') return askHttpAuth(req);
  $('what').textContent = changeSentence(req);
  if (req.action === 'close') {
    $('heading').textContent = t('confirm_heading_close');
    $('where-group').hidden = true;
    // Closing is the one answer here that cannot be taken back from this window.
    $('allow').removeAttribute('suggested');
    $('allow').toggleAttribute('destructive', true);
    $('items').hidden = false;
    for (const line of req.items ?? []) {
      const li = document.createElement('li');
      li.textContent = line;
      $('items').append(li);
    }
  }
  if (req.text !== undefined) {
    $('text').hidden = false;
    $('text').textContent = req.text;
  }
  // "Always allow" is the old "don't ask again" as a third answer: on a site it switches the
  // confirmation off for that origin, before closing tabs it switches that question off.
  const answer =
    (allow: boolean, remember = false) =>
    async () => {
      await browser.runtime.sendMessage({ type: 'confirm:answer', id, allow, remember });
      window.close();
    };
  $('allow').addEventListener('click', answer(true));
  $('always').addEventListener('click', answer(true, true));
  $('deny').addEventListener('click', answer(false));
  // Deny has the focus: Enter on a window that popped up unexpectedly must not approve anything.
  $<Gtk.Button>('deny').button.focus();
}

void main();

/**
 * What is about to change, in one sentence the person can check against what they see on screen.
 *
 * Keys and chosen values go in as their own sentence rather than into the free text block: a press
 * can SUBMIT a form, and "Allow this change?" next to a field name does not say that. This is the
 * same reasoning as showing a script whole (ADR 0012) — consent to an effect nobody was told about
 * is not consent.
 */
function changeSentence(req: ConfirmRequest): string {
  switch (req.action) {
    case 'fill':
      return t('confirm_fill', req.target);
    case 'enterCode':
      return t('confirm_enterCode', req.target);
    case 'upload':
      return t('confirm_upload', req.target);
    case 'click':
      return t('confirm_click', req.target);
    case 'press':
      return req.typed
        ? t('confirm_type', req.keys ?? '', req.target)
        : t('confirm_press', req.keys ?? '', req.target);
    case 'select':
      return t('confirm_select', req.values ?? '', req.target);
    case 'check':
      return t(
        'confirm_check',
        req.target,
        t(req.state === 'off' ? 'confirm_state_off' : 'confirm_state_on'),
      );
    default:
      return t('confirm_close', req.target);
  }
}

/**
 * "Run this script?" (ADR 0012). The code is the point of this window: it is shown whole, in a
 * scrollable block, because consent to code nobody can read is not consent.
 *
 * Two answers only. "Always allow" is gone here on purpose — it would turn a per-site rule into
 * standing permission for code that has not been written yet, and the capability switch in the
 * browser is where that decision belongs.
 */
function askScript(req: ConfirmRequest): void {
  const who = req.session || t('confirm_agent');
  $('heading').textContent = t('confirm_heading_script');
  document.title = t('confirm_heading_script');
  // Set as text: the session label comes from the bridge, the agent's side.
  $('what').textContent = t('confirm_script', who);
  $('text').hidden = false;
  $('text').classList.add('code');
  $('text').textContent = req.code ?? '';
  $('always').hidden = true;
  const answer = (allow: boolean) => async () => {
    await browser.runtime.sendMessage({ type: 'confirm:answer', id, allow, remember: false });
    window.close();
  };
  $('allow').addEventListener('click', answer(true));
  $('deny').addEventListener('click', answer(false));
  // Deny has the focus: Enter on a window that popped up unexpectedly must not run code.
  $<Gtk.Button>('deny').button.focus();
}

/**
 * "Sign in at <host> as <user>?" (ADR 0033). Host, realm and user name are all the window knows: the
 * password never reaches it. No "Always allow": a credential is a decision per call, never a rule.
 */
function askHttpAuth(req: ConfirmRequest): void {
  const who = req.session || t('confirm_agent');
  $('heading').textContent = t('confirm_heading_httpAuth');
  document.title = t('confirm_heading_httpAuth');
  // Set as text: session, realm and user name are all someone else's words.
  $('what').textContent = t('confirm_httpAuth', who, req.target, req.text ?? '');
  if (req.realm) {
    $('text').hidden = false;
    $('text').textContent = t('confirm_httpAuth_realm', req.realm);
  }
  $('always').hidden = true;
  const answer = (allow: boolean) => async () => {
    await browser.runtime.sendMessage({ type: 'confirm:answer', id, allow, remember: false });
    window.close();
  };
  $('allow').addEventListener('click', answer(true));
  $('deny').addEventListener('click', answer(false));
  // Deny has the focus: Enter on a window that popped up unexpectedly must not sign in anywhere.
  $<Gtk.Button>('deny').button.focus();
}

/**
 * "<session> wants to read <site>" (ADR 0010). Every yes asks the browser for the site's host
 * access in the same click, as the FIRST await (Firefox's user gesture); a browser that says no
 * turns the answer into a refusal.
 */
function askAccess(req: ConfirmRequest): void {
  const who = req.session || t('confirm_agent');
  $('heading').textContent = t('confirm_heading_access');
  document.title = t('confirm_heading_access');
  // Set as text: the session label comes from the bridge, the agent's side.
  $('what').textContent = t(
    req.level === 'write' ? 'confirm_access_write' : 'confirm_access_read',
    who,
    req.origin,
  );
  $('allow').setAttribute('label', t('confirm_allow_once'));
  $('always').setAttribute('label', t('confirm_always'));
  $('session').hidden = req.canScopeSession !== true;
  const answer = (scope: AccessScope) => async () => {
    let allow = scope !== 'deny';
    if (allow) allow = await browser.permissions.request({ origins: [originPattern(req.origin)] });
    await browser.runtime.sendMessage({
      type: 'confirm:answer',
      id,
      allow,
      remember: false,
      ...(allow || scope === 'deny' ? { scope } : {}),
    });
    window.close();
  };
  $('allow').addEventListener('click', answer('once'));
  $('session').addEventListener('click', answer('session'));
  $('always').addEventListener('click', answer('always'));
  $('deny').addEventListener('click', answer('deny'));
  $<Gtk.Button>('deny').button.focus();
}

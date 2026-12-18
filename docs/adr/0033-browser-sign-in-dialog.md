# 0033: The browser's own sign-in dialog

- **Status:** accepted
- **Date:** 2026-12-18
- **Refines:** [0020](0020-one-time-codes-the-person-relays.md) (a narrow method behind its own switch), [0005](0005-the-person-sees-and-stops-the-agent.md) (switches)

## Context

A site that answers 401 with `WWW-Authenticate: Basic` or `Digest` makes the browser open its own
sign-in window. That window is no page: no DOM, no ref, nothing a content script can read or click.
Every page method on such a tab used to hang or fail without a reason, and the agent could not tell
"waiting for a login" from "broken".

## Decision

1. **Detect.** `webRequest.onAuthRequired` is registered at load (like the request log). While the
   switch `httpAuth` is off the listener answers `{}` at once, so the browser's dialog appears as it
   would without Beifahrer. While on, it holds the request per tab and keeps host, realm, scheme and
   proxy flag, never a path or query.
2. **Report.** `page.authChallenge` (tool `page_auth_status`, `read`) says what waits. Every other
   page method on that tab fails with `auth_required` naming host and realm, but only for an agent
   that may read the origin that asks.
3. **Answer.** `page.authRespond` (tool `page_auth_respond`, `write`): `cancel`, or `login` with a
   user name and password the person gave the agent. A login is confirmed EVERY time
   (`ALWAYS_ASK`, which no `confirmWrites: false` silences). The window shows session, host, realm
   and user name; the password never reaches it.
4. **Hand back.** After 25 seconds without an answer, or when the person declines, the listener
   returns `{}` and the native dialog takes over. The person's own login is never swallowed. The
   clock stops while the confirmation window is open.
5. **Switch and permission.** `httpAuth` is off by default, person-only. Switching it on asks for
   `webRequest` plus `webRequestAuthProvider` (Chromium MV3) or `webRequestBlocking` (Firefox MV2),
   all optional. Safari has neither; the row is hidden and the method says so.

## Guards

- The password lives in the call params and in the callback handed to the browser. It is in no
  result, error, activity entry or confirm request; the parser's errors never repeat a value.
- The activity log holds method words and host only (no params).
- `asyncBlocking` is the one form both engines take (Chromium 120+, Firefox 128+).
- Firefox `data_collection_permissions` already lists `authenticationInfo` as optional: unchanged.

## Consequences

- The Leitplanken rule "never fill a password field" gains a third, narrow exception: a browser
  sign-in dialog the person's credentials are handed to, per call, with a window.
- A Digest login works the same way: the browser computes the response.

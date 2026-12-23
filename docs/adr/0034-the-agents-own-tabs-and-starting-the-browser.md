# 0034: The agent's own tabs, and starting the browser

- **Status:** accepted
- **Date:** 2026-12-23
- **Refines:** [0010](0010-temporary-access-and-asking-on-demand.md) (where a level comes from), [0013](0013-all-sites-without-asking.md) and [0016](0016-scripts-without-asking.md) (when nobody is asked), [0005](0005-the-person-sees-and-stops-the-agent.md) (switches)

## Context

An agent that researches something needs sites nobody can name beforehand. The policy asks for a level
per site, and "All sites" ([0013](0013-all-sites-without-asking.md)) answers a different question: it
opens every tab the person has, for a limited time. What was missing is a place where the agent works
on its own while the person's tabs stay as closed as they were.

Two smaller gaps belong to it. The agent could not open a window apart from the one the person is
using, and with the browser closed every tool failed until the person opened it.

## Decision

1. **A switch, `ownTabs`** ("Use its own tabs freely"), off by default and person-only. With it on, a
   tab the agent session opened itself is at `write` on every site the person set **no** level for,
   and neither writes nor scripts ask there.
2. **A rule the person made wins.** A site at *Nothing* stays closed, with every other host of the same
   registrable domain, because they share a sign-in; one at *Read* stays at Read, and
   one at *Read + edit* asks as it did. The tab is the agent's, the account behind the site is not.
3. **Everything else stays in force:** the pause, the restricted hosts, every other feature switch
   (`page_evaluate` still needs *Run scripts*), the methods that always ask (`page.authRespond`), and
   the ban on password fields. An upload and a one-time code ask as well (`OWN_TAB_ASKS`): what they
   put into a page is the person's, not the web's. Frames are asked under their own origin.
4. **Whose tab it is, the extension knows.** `own-tabs.ts` records it by the extension's own id for the
   connection. Nothing the agent sends can claim a tab. A tab is own when Beifahrer opened it for the
   session (`tabs.open`, new tabs of `windows.create`), or when a page in an own tab opened it while
   the session's own action ran there. A tab the person opens is never own.
5. **It ends** when the session disconnects, the tab closes, the switch goes off, or the person presses
   *Take over* in the popup, for a running call at its next check. The record is in memory only; losing it narrows access.
6. **The agent may close its own tabs** without *Manage tabs and windows* and without the window that
   lists them. A call that names one other tab as well is an ordinary call.
7. **`tab_open` takes `newWindow`**, so the work can happen beside the person's window.
8. **`browser_start`** (MCP, needs `--allow-write`) starts the browser when none is connected and waits
   for the extension. It takes a browser name from a fixed list and nothing else: no URL and no
   arguments, because a URL on a command line opens a page with the person's cookies and no policy in
   front of it. It starts nothing when a browser is connected, when the **person** disconnected the
   session, inside a Flatpak sandbox, or when the extension is known not to be in that browser.

## The risk, stated

An own tab uses the person's browser profile, so it is **signed in as the person** wherever they are.
A page the agent reads there can try to talk it into something, and no window stands in between. The
switch also opens a way out: what the agent read on an allowed site can end up on any other, which the
`read` rule for a URL the agent supplies prevents everywhere else. The warning in front of the switch
names both. A tab the person goes on using stays the agent's until they take it over: the popup says so,
but no signal tells a person's navigation from the page's own without another browser permission. The answer for a site that
matters is a level of its own: *Nothing* keeps the agent out of it everywhere.

A separate profile or container was considered. Firefox has containers and Chromium has no equivalent
an extension can use, so the promise would hold in one browser only. A private window needs its own
permission from the person and loses the sign-ins the tasks need.

## Consequences

- The extension holds the "all sites" host permission for as long as the switch is on. Turning it on
  asks for it, turning it off gives it back unless something else needs it. In Chromium any
  site at *Read* or higher does, since removing the pattern would take that site's access along.
- `tabs_list` marks such tabs `own: true`, to the owning session only.
- The switch is hidden in Safari.
- `browser_start` is the one thing Beifahrer starts outside a browser for an agent. It runs in the
  bridge and is no gate: what a connected browser allows is decided in the extension as before.

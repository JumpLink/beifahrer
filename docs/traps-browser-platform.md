# Browser and platform traps already paid for

Every entry is a measured behaviour of the platform that cost time, not a preference. They were
moved out of [AGENTS.md](../AGENTS.md) — where they were loaded on every turn — and nothing here is
a task list: each one is a fact the code already accounts for, kept with the reason so it is not
"simplified" back into the bug.

Companion files: [traps-extension-code.md](traps-extension-code.md) ·
[traps-build-and-test.md](traps-build-and-test.md) · [gjsify-gaps.md](gjsify-gaps.md).

## Engine differences that shape the code

## Why there is no `page_console`

A page's console is not readable by a WebExtension: a content script shares the page's DOM but not its
JavaScript world, so the page's `console.log` goes to the page's console and the content script's to
the extension's, and no API bridges the two. The only route into the page's world is defeating the
page's CSP with a `<script>` element — the same thing
[ADR 0012](adr/0012-running-the-agents-own-script-in-the-page.md) refuses for `world: "main"`. A tool
that answered "no entries" would be a lie, and a lie there is worse than a gap, because an agent
debugs with it: it would conclude the page logged nothing when it cannot know. So the question behind
"the button did nothing" is answered by `page.network` instead (see the optional `webRequest`
feature), and the absence of a console tool is a decision to keep, not a backlog item.

## Engine differences that shape the code

- **Chrome ≥ 137 ignores `--load-extension`.** The e2e needs Chrome for Testing / Playwright's
  Chromium, not the branded browser.
- **An offscreen document gets no `change` event for `prefers-color-scheme`, at least under a DevTools
  media override** (Chromium 149, 2026-11-04: `matchMedia(...).matches` flipped, the listener never
  ran). `entrypoints/offscreen/main.ts` therefore also re-reads the answer every 3 s and reports only
  a change. A real OS scheme change was not measured; the poll covers both.
- **Safari's extension service worker hangs on `new WebSocket('ws://127.0.0.1:…')`.** No error, no
  CPU, no later event: every page waiting on the worker stays white, and even the Web Inspector
  console attached to it evaluates nothing. It only bites once a token is set, because only then
  does the worker connect. So `safari-mv3` uses a non-persistent background PAGE
  (`background.scripts`), where the same bundle connects at once. It needs no host permission
  for 127.0.0.1. Measured on Safari 27.0 / macOS 27, 2026-09-25, with beacons to a local HTTP
  server, because the console was dead: skipping only the constructor kept the worker alive.
- **Safari never delivers `tabs.sendMessage` to a script that `scripting.executeScript` injected.**
  The agent was in the tab (`globalThis` flag set, `browser` present), yet a throwaway listener saw
  0 of 5 messages and every send came back `undefined`, with a frame address, without one, and
  through `sendResponse` as well as a returned Promise. `executeScript` with a `func` DOES hand its
  result back, promises included, so `inject.ts` asks the agent that way on Safari
  (`__beifahrerAsk`, `askByScript`) and Firefox and Chromium keep `tabs.sendMessage`. The in-page
  pill's hide-before-screenshot goes the same way (`tellPage`). Frames are not measured on Safari.
  Measured on Safari 27.0.1, 2026-10-04. Without this every `page.*` call answered `not_found: the
  page did not answer`, although policy and host grant were fine.
- **Safari's `permissions` API refuses the name `downloads` outright, so any call naming it throws
  before the manifest is even read.** Measured on Safari 27.0.1, extension 0.1.25 (safari-mv3),
  2026-11-06: Safari Settings → Extensions → Beifahrer showed "options: a section failed
  (options.js:16:5357)", with no way to tell which of the eight `guarded()` sections in
  options/main.ts failed or why — Safari's error list shows only the FIRST argument of
  `console.error`. WebKit's own source pins it down:
  `WebExtension::supportedPermissions()` (Source/WebKit/UIProcess/Extensions/WebExtension.cpp) is a
  fixed, compiled-in list — `activeTab, alarms, clipboardWrite, contextMenus, cookies,
  declarativeNetRequest*, menus, nativeMessaging, notifications, scripting, storage, tabs,
  unlimitedStorage, webNavigation, webRequest` plus a few behind feature flags — that carries
  `webRequest` but has no `downloads` entry at all. `WebExtensionAPIPermissions::
  validatePermissionsDetails` checks every requested permission NAME against that list before
  anything else, including before the manifest's own `optional_permissions` is ever read
  (`verifyRequestedPermissions` runs only after, and for `contains()` is never called), so
  `browser.permissions.contains({ permissions: ['downloads'] })` throws
  `"'downloads' is not a valid permission"` on Safari on every call, regardless of what the
  manifest declares — that uncaught rejection was `renderSavesWarning`'s. Fixed two ways: `guarded`
  now names the failing section and the message in the FIRST `console.error` argument
  (`options: section <name> failed: <message>`), so Safari's list points at a cause next time;
  and `savesPermissionSupported()` (extension/src/saves.ts) probes `permissions.contains` once,
  caches the answer, and answers false on ANY throw, never inferring unsupported from the browser's
  name. `renderSavesWarning` hides the "Take hidden downloads" switch and its warning row entirely
  where unsupported, and `setCaptureSaves` refuses to switch it on even if called directly — fail
  closed, the same pattern as `groupApi()`/`sessionsApi()` for `tabs.group` and
  `sessions.recentlyClosed`. `webRequest` (used by "See what a page requests") IS in
  `supportedPermissions()`, so `renderNetWarning`/`setNetwork` are unaffected.
- **Safari grants host access one site at a time, through its own prompt.** `permissions.request`
  for one origin works once the person has allowed the site in Safari (toolbar badge, or Settings →
  Websites); for the all-sites patterns it answers `false`. The popup therefore does not offer
  "all sites" on Safari. Whether Safari answers the same when the extension is signed (this one
  loads as a temporary extension, which Safari drops after 24 hours or on quit) is not measured.
- **`permissions.request({ origins: ['<all_urls>'] })` can resolve `true` with no prompt at all,
  on an affected WebKit.** `WebExtensionContext::permissionState` matched the pattern against the
  extension's own base URL and reported it `GrantedImplicitly` before checking whether the pattern
  was `<all_urls>` itself — so a request for all sites short-circuited to "already granted" and the
  native dialog never ran (bugs.webkit.org/288641, rdar://140010739, fixed in WebKit commit
  `4fd2be2`; not measured which Safari ships the fix). From the options page this reads exactly
  like "the Allow button does nothing": the switch flips on, nothing visible happens, and
  Screenshots still cannot capture a tab. The fix never trusts the resolved boolean alone —
  `requestAllUrls()` (options/main.ts) confirms with `permissions.contains` and tells a real refusal
  apart from this silent one, so the page can say where to actually grant it (Safari Settings →
  Extensions or Websites) instead of repeating a button that already "worked".
- **A background PAGE (Safari, Firefox MV2) that never declares `color-scheme` always reads
  `prefers-color-scheme: light`, even in a dark system.** WebKit does not infer dark-mode support
  for a document that never opted in ("Dark Mode Support in WebKit"); a WebKit engineer confirms
  this holds for extension background contexts too (w3c/webextensions#242). The popup, options and
  confirm pages already carry `<meta name="color-scheme" content="light dark">`; the background
  page draws nothing and had none, so `toolbar.ts`'s `matchMedia` check always answered `false` and
  the toolbar bus painted in the dark ink (near-black) on a dark Safari toolbar — invisible. Fixed
  by `optInColourScheme()` setting `documentElement.style.colorScheme = 'light dark'` at
  `installToolbar()`, feature-detected on `typeof document`, which is also what tells a background
  PAGE apart from an MV3 service worker (Chromium, Edge) that has no `document` at all.
  **Amendment, incident 2026-11-05/06 (safari-mv3 0.1.25, Safari 27.0.1, macOS 27, automatic
  light/dark by time of day):** opting in made the FIRST read correct but not a LATER one. Measured
  sequence: dark at night (icon correctly light) → system switched to light during the day → icon
  stayed light (wrong) through two `refreshToolbar()` calls, each re-reading
  `matchMedia('(prefers-color-scheme: dark)').matches` → turning the extension off and on in
  Safari's settings (which recreates the background page) made it correctly dark again. The
  background page is kept alive for as long as the bridge's WebSocket is connected, so it can live
  for hours — and once Safari evaluates `prefers-color-scheme` for a document, that document's
  `MediaQueryList` neither fires `change` again nor updates `.matches` for a LATER system
  appearance change: no WebKit bug or Apple doc names this exact staleness for a long-lived
  extension background page, so this half of the claim is `<verify>`; it rests on the measurement
  above, not a citation. (The nearest documented relatives are both about a *different* kind of
  staleness: Firefox's own `bugzilla.mozilla.org/1587723`, "no `change` event ever fires on a
  WebExtension background page" — Beifahrer's `installScheme`/offscreen document already answers
  that one for Chromium's MV3 worker, which has no `matchMedia` at all — and WebKit's
  `bugs.webkit.org/266853`, a PWA's `prefers-color-scheme` not moving while the app stays open,
  which is the same *symptom* in a different host but not evidence about extension background
  pages specifically.) No Safari-only fix erases the ink question (no `icon_variants` dark/light
  manifest entry removes it either: WebKit added `icon_variants` support in STP 204 / 283118@main,
  but it is a set of ICON FILES per `color_schemes`, not a live signal the extension's own code can
  read — using it would mean giving up the single coloured bus icon for a second always-grey
  "template" set, since Safari only applies the system tint to monochrome template images
  (lapcatsoftware.com/articles/blues.html), which is a bigger product change than this fix, not a
  smaller one). The fix instead gives Safari a FRESH source: every freshly loaded extension page
  (popup, options, confirm) reports its own, currently-evaluated `prefers-color-scheme` to the
  background on load and on its own `change` event (`reportPageScheme`, scheme.ts) — a short-lived
  page is never kept alive long enough to go stale the same way. `resolveSchemeDark` (core,
  toolbar.ts) prefers that report over the background's own `matchMedia`, which stays ahead of the
  Chromium offscreen document's report as before. **The residual gap is named, not hidden:** a
  scheme change on Safari while no popup, options or confirm window is open, and before the
  background page itself is ever recreated, is still invisible to the icon until one of those pages
  next opens — there being no page to report it is not itself detectable, so the background's own
  (possibly stale) `matchMedia` answer stands until then.
- **Safari has neither `tabGroups` nor `sessions`.** `capabilities()` leaves out the methods that
  need them (`NEEDS_API` in handlers.ts), so the agent never gets offered a tool the browser
  cannot serve.
- **Safari's `storage.session` answers `Exceeded storage quota` on a log of ≤ 20 tiny entries,
  and keeps answering it on every later write once it has.** Measured on Safari 27.0.1, extension
  0.1.22 (safari-mv3), 2026-11-05: the first ~20 MCP calls (outline, read, find, rows, navigate,
  click, press, wait, expect, tabs.open) worked, then every call failed, `tabs.list` included,
  with `Invalid call to browser.storage.session.set(). Exceeded storage quota.` — the activity
  log (`ACTIVITY_LIMIT = 20`, `PREVIEW_CHARS = 40`, packages/core/src/activity.ts) is nowhere
  near Chrome's documented 10 MB (1 MB before Chrome 111) session-storage limit, and no WebKit
  source or Apple doc names a smaller `storage.session` number for Safari
  (<verify: the exact Safari `storage.session` byte or item quota, and whether it counts an
  item's OLD value as still held while the new one is written>). The bug was `track()`'s
  `finally` awaiting the session write unguarded, so a quota failure there turned an otherwise
  successful call into `failed` — the opposite of the file's own "a lost log is better than a
  stored one". `persist()` now never throws out of `track()`: one write, on failure one
  remove-and-retry, and on failure again the log simply stays in memory for that call and every
  one after it (extension/src/activity.ts). `storeGrants` (grants.ts) throws a plain message
  instead of the browser's raw error on the same failure, but stays fail-closed: a grant that
  could not be written is still not stored.
- **Firefox's `permissions.request` must be the first `await` in the click handler.** Any earlier
  await ends the user gesture and the request silently fails (see popup/options).
- **A Manifest V3 content script cannot `eval` or `new Function`.** It shares the extension's
  content security policy, `script-src` there may only name `self`, `none`, `wasm-unsafe-eval` and
  (unpacked) localhost, and Chrome refuses to INSTALL an extension whose `extension_pages` policy
  contains `'unsafe-eval'` — so there is no manifest that unlocks it. A Manifest V2 content script
  has no CSP of its own and may. This is why `page_evaluate` works in the Firefox build and answers
  `unsupported` in the Chromium and Safari ones (ADR 0012), and why the e2e's script run is
  engine-dependent. The workarounds (`userScripts` with *Allow user scripts*, `chrome.debugger`) are
  developer-mode powers, not capabilities to quietly reach for.
- **The confirm window is a tab too.** `sender.tab` cannot tell it from a content script;
  `sender.url` can (background.ts).
- **MV3 service workers sleep.** Every socket pings every 20 s. With no session connected, a
  30-second alarm (Chromium's minimum) wakes the worker to probe the range again.
- **Chromium's `captureVisibleTab` wants `<all_urls>`.** A per-origin grant is not enough, which is
  why the Screenshots switch in the options page asks the browser for all sites in the same click
  (ADR 0009). Firefox does not even *define*
  `tabs.captureVisibleTab` until `<all_urls>` is granted, so it is looked up per call, never at
  hello time.
- **Firefox ignores the port in a host permission.** It reports `http://127.0.0.1:8080/*` as granted
  by `permissions.contains` and then refuses `executeScript` with "Missing host permission for the
  tab". Grants are therefore per host (`originPattern()`), and the policy, which compares exact
  origins including the port, stays the gate.
- **Chromium's `permissions.remove` subtracts by URL-pattern coverage, not by identity.** Removing
  `http://*/*` + `https://*/*` (ADR 0010's "all sites" grant) also strips any narrower host
  permission those patterns cover — a site's own, requested long before any wildcard grant existed
  — whether or not the wildcard was ever actually granted. `hostsToRelease` (policy.ts) holds the
  wildcard back while any site is still `needed`, rather than release it and rely on the missing-
  grant prompt to win it back; measured with a throwaway probe extension, since `permissions.request`
  never resolves headless with nobody to click the browser's own bubble (had to seed the profile's
  stored extension permissions directly). Firefox removes exactly the listed patterns.
- **Lazy tabs differ per engine** (from the API docs; the e2e covers the restore, not each
  branch). Firefox creates `discarded: true` tabs with a `title`, but not pinned ones. Chromium
  rejects the key, so its tabs are created and then discarded once the URL has committed
  (`openLazy` in sessions-store.ts). A loading Chromium tab reports its target in `pendingUrl`
  with `url` empty, so tab listings read both.
- **A whole window is closed with `windows.remove`**, not tab by tab, so that the browser's
  recently-closed list holds it as one window (the e2e restores it from there).

## Synthetic input reaches the page but not the browser

- **A synthetic key event performs no browser default action.** An event created in a content
  script and dispatched on the page is untrusted, and a browser does nothing for it: a real Enter
  submits the form, a dispatched one does not, and `preventDefault()` on the keydown means "the page
  handles this key", not "Beifahrer must not". So `press` in page-agent.ts dispatches the three
  events and then does the default action itself for the keys whose behaviour the platform fixes
  (the character appears, Backspace deletes, Tab moves the focus, Enter submits, Space ticks) —
  and only when the keydown was not cancelled, which is what the page claiming a key looks like.
  Two consequences worth keeping: browser keys (F12, Ctrl+T) are refused BY NAME rather than
  dropped, because a dropped key looks like a page that ignored it; and a page that checks
  `event.isTrusted` sees `false`, which no amount of care in the page agent can change — only
  `page.evaluate` in Firefox's own world is closer, and that is not the same thing.
- **Firefox will not let an extension's synthetic paste carry data.** The page's listener receives
  the event, but `getData()` returns '' for data an extension set. This is deliberate principal
  isolation, not a bug to fix. Rich-text filling therefore uses paste in Chromium and
  `execCommand` in Firefox, and checks after every step that the text actually landed
  (`fillRich` in page-agent.ts).

## A React page does not take the DOM at face value

- **React lets a value into its model only when the tracker and the DOM disagree.** React
  installs an own `value`/`checked` property on every controlled field (read verbatim in the
  source of 18.3.1 and 19.1.0, `inputValueTracking.js`; 19's `react-dom-bindings` copy is the
  same), whose set-trap mirrors a write into a private cache while the DOM moves too, and whose
  getter still reads the live DOM. `updateValueIfChanged` at the change gate compares that cache
  with the live DOM, so a write through the trap re-syncs both and counts as "no change": the
  field shows the text, the component state stays empty, the submit goes out blank. That is the
  0.1.38 bug image (2026-12-10, Firefox 161, GitHub's new-organization form: `page_fill`
  answered `stuck: true`, the DOM held the name, the state was empty, GitHub answered 422
  "Organization name can't be blank") — and a fill that regresses into writing through the
  page's own trap reproduces it exactly.
- **Beifahrer's write bypasses the page's trap in both engines, by construction.** In Firefox
  the content script sees the DOM through an Xray, in Chromium through the isolated world's
  own wrapper; the page realm's own-property trap is not on that path, so the extension's write
  hits the prototype setter and leaves the tracker's cache stale — which is precisely what
  makes the write count as a change once the input event reaches React's root gate. The page
  agent touches the page compartment only for the file chooser and the drag-drop upload
  (`wrappedJSObject`, `cloneInto`); a fill routed that way would re-enter the trap and produce
  the 0.1.38 image. So the fill path stays on the extension side of the compartment line, and
  the e2e fixture (`trackLikeReact` in browsers.e2e.mjs) rebuilds the tracker verbatim and
  asserts `trap:0 seen≥1 changed≥1` for press, fill and check in both engines — measured
  636/636 after the 0.1.38 report. The class is guarded, not trusted.
- **`stuck: true` says the DOM holds the text, never that the page accepted it.** The fill
  answer reads the field back, and a framework gate sits between the DOM and the model. The
  0.1.38 report itself could not be reproduced in the harness — the real page is login-gated
  and the person's browser is not a test bed — so its cause on that page remains open. What
  the fixture rules out, in both engines and by name, is a fill regression into the trap
  shape.

## Headless and remote drivers

- **Headless Chromium takes one start URL.** A second one makes it exit with "Multiple targets are
  not supported in headless mode". The e2e opens further tabs over the DevTools endpoint.
- **No remote client may navigate a tab to an extension page.** Chromium answers `/json/new` with
  ERR_FILE_NOT_FOUND, Firefox's BiDi with "not allowed in this context", and Firefox drops
  `--start-url moz-extension://…`. `tests/e2e/ui-pages.mjs` opens them from the extension's
  service worker (Chromium) and the browser window in BiDi's chrome scope (Firefox).
- **Chromium has component extensions with a `background.js` worker too.** Pick Beifahrer's by
  its manifest (`default_locale`), not by the worker's file name.
## Downloads a page starts out of sight (ADR 0019)

- **`downloads.onCreated` sees the blob, but not in time to cancel it.** Measured with
  `probes/downloads/run.mjs`: both browsers deliver the `blob:` URL, also for a blob revoked on the
  next line, yet a cancel on a small blob loses the race (Firefox: "already complete"; Chromium
  completes about as often as it cancels). Take the bytes first, then `cancel`, wait until the state
  is not `in_progress`, `removeFile` (Chromium rejects it unless complete) and `erase`.
- **A revoked blob is unreadable.** `fetch(blob:)` fails once the page revoked it, in both browsers.
  Leave the browser's copy and say so.
- **`DownloadItem` has no tab id**, so a capture cannot tell which tab started the save.
- **The "ask where to save" dialog is not an event** (issue #127, `probes/downloads/dialog.mjs`, headless,
  profile set to ask). Chromium creates the item with an empty `filename` and, headless, ends it as
  `interrupted` / `USER_CANCELED` at once; a person would leave it `in_progress` without a name. Firefox
  creates NO item for a click-started download until the person answers (only a `.part` file shows).
  `downloads.download({ saveAs: false })` does not help a page's own click: Chromium still honours the
  profile's prompt and cancels, Firefox skips the dialog for an extension download, but capture cannot
  turn the page's click into one. So a nameless running item at the end of the wait is reported as
  `dialog`, and no item at all ends in the capture timeout, whose message names the dialog.
- **A permission in both `permissions` and `optional_permissions` loads fine** (the e2e build does
  exactly that for `downloads` and `webRequest`).

## The browser's sign-in dialog (ADR 0033)

- **`onAuthRequired` needs a blocking form.** Firefox takes `["blocking"]` and a returned Promise;
  Chromium MV3 has no promise return and no `webRequestBlocking`, so use `["asyncBlocking"]` with
  the callback (Chromium 120+, Firefox 128+). That works in both.
- **Permission names differ.** Chromium MV3: `webRequest` + `webRequestAuthProvider`. Firefox MV2:
  `webRequest` + `webRequestBlocking`. Both are optional here.
- **`addListener` throws without the auth permission** (Chromium), so it is wrapped and retried on
  `permissions.onAdded`; unguarded it would take the background script down.
- **After a cancel** Chromium shows the 401 body; Firefox leaves an empty page, so the tab's URL is
  not a web page for the gate (measured in the e2e run).
- Safari has no such API; the capability is absent and the options row is hidden.

## The macOS app bundle and Safari's registration (ADR 0026 § 9)

- **Only the bundle's `CFBundleExecutable` may ask SafariServices.**
  `SFSafariExtensionManager.getStateOfSafariExtension` from any other binary in the same signed
  `.app` (0.1.26 had it at `Contents/Helpers/safari-ext-helper`) fails with `SFErrorDomain Code=1`
  (LaunchServices -10814), so the row read "Unknown". Hence the Swift main at
  `Contents/MacOS/beifahrer` with its `--safari-ext` mode. Measured on probe apps, macOS 27,
  2026-11-07.
- **Safari rejects a locally re-signed build of the extension.** Running `xcodebuild` or
  `extension/scripts/safari-build.sh` also re-registers the extension to that local build, and
  Safari then turns it off in the installed app as well. Recover: `pluginkit -r` + `lsregister -u` on
  the local build, then `lsregister -f /Applications/Beifahrer.app` and `pluginkit -a` on its
  `.appex`. Only a notarized build is a measurement for the Safari row.
- **A stale Dock `recent-apps` entry keeps a generic icon.** The app's bundle id was once
  `eu.jumplink.beifahrer.Cli`; a Dock entry recorded under the old id shows a blank icon even after
  the installed app carries `eu.jumplink.beifahrer` and the bus. Removing that entry from
  `com.apple.dock` `recent-apps` (then `killall Dock`) leaves only the entry under the current id,
  2026-11-07.
- **A GTK `quit` action stops the system from quitting the app (ADR 0024 § 6).** On macOS GTK 4's
  `applicationShouldTerminate:` runs the action `quit` and answers "cancel"; with that action present
  the process outlived a quit request from `NSRunningApplication.terminate()` (the same path as
  Dock → Quit and logout), without it the process ended at once. Register no `quit` action.
  Measured with a minimal GJS `Gtk.Application` on Homebrew GTK 4, macOS 27, 2026-11-07.

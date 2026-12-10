# 0032: AMO policy: no remote code, honest data categories

- **Status:** accepted
- **Date:** 2026-12-09
- **Decided by:** the person, before 0.1.37
- **Relates to:** [0012](0012-running-the-agents-own-script-in-the-page.md) (`page.evaluate`), [0029](0029-history-an-opt-in-log-of-what-the-agent-did.md) (§ 4 "nothing leaves the device")

## Context

Mozilla's [add-on policies](https://extensionworkshop.com/documentation/publish/add-on-policies/)
require an add-on to be self-contained and not load remote code for execution, and to disclose data it
collects or transmits. Two things in Beifahrer did not hold up.

1. `page.evaluate` compiles agent-supplied code with `new Function` in the Firefox content script.
2. The manifest said `data_collection_permissions: { required: ['none'] }`. Mozilla counts data an
   add-on hands to a native app as transmission, and Beifahrer sends page content, addresses and
   actions over the loopback socket to the bridge and on to the agent.

## Decision

**1. The AMO listed build has no `page.evaluate`.** `beifahrer-<v>-firefox-amo.zip` gets its own
bundles of `background`, `page-agent`, `popup` and `options`, built with `__AMO_LISTED__=true`. The
code path that compiles a string is not in them. The method answers `unsupported` with a plain
sentence, `capabilities()` leaves it out, and the "Run scripts" switch is not shown. The build fails
if that zip's JS contains `new Function` or `eval(`. The self-hosted signed XPI (unlisted channel)
keeps `page.evaluate` unchanged: ADR 0012 still holds there.

**2. The manifest declares the categories.**

| Category | Kind | Why |
|---|---|---|
| `websiteContent` | required | page text, outlines, downloads and the like go to the agent: the primary function |
| `websiteActivity` | required | clicks, typing, selecting, uploading: the agent's actions |
| `browsingActivity` | required | tab lists, URLs and titles |
| `authenticationInfo` | optional | one-time codes and QR logins flow only behind their own off-by-default switches |

Screenshots, the request log, downloads and uploads fall under `websiteContent` or `websiteActivity`,
already required, so they need no entry of their own. This applies to every Firefox manifest (listed
and unlisted). The manifests carry no `gecko_android` while the app has no Android port (#284): AMO
reads that key as "available for Firefox for Android", and the extension alone does nothing there.
When it returns, it needs `strict_min_version` 142.0, the first Android release that reads the key.

## Consequences

- Firefox shows a data-collection paragraph at install. That is the truth.
- Store texts and privacy statements say "nothing goes to a server", not "nothing leaves the device".
- A script run on Firefox needs the GitHub release build, not the AMO one.

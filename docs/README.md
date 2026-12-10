# docs

Reference material for Beifahrer. The rules an agent needs on nearly every task are in
[AGENTS.md](../AGENTS.md) — this directory holds what is read when a task reaches for it.

| Document | Holds |
|---|---|
| [overview.md](overview.md) | What Beifahrer is, the extension/bridge split, and why builds produce two bundles |
| [security/](security/README.md) | The hard rules that keep the person in control: policy enforcement, `page.evaluate`, frames, access control, data handling |
| [conventions.md](conventions.md) | Commits, versioning, licences, docs language, and PR screenshot workflow |
| [adr/](adr/) | The design decisions, one file each, numbered and immutable once accepted. A rule in `AGENTS.md` that names an ADR points here |
| [store/](store/) | Store submissions: what the listing generator (`gjsify webext listing`) does not write, privacy policy, screenshots, and what is still undecided ([index](store/README.md)) |
| [macos-run.md](macos-run.md) | Running this repository on an Apple-silicon MacBook: prerequisites, build, run, and the failures that only look like Beifahrer bugs |
| [traps-browser-platform.md](traps-browser-platform.md) | Engine facts paid for: Safari's dead worker, the MV3 CSP that forbids `eval`, `permissions.remove` subtracting by coverage, synthetic input, React's value-tracker gate, headless drivers |
| [traps-extension-code.md](traps-extension-code.md) | Code facts paid for: `decide()`'s union, the three layers of a frame's identity, the loop that measured the gap instead of the work |
| [traps-build-and-test.md](traps-build-and-test.md) | Build and test facts paid for: the stale test bundle, `gjsify check`'s colours, `update_url`, the person's port range, what the e2e cannot do headless |
| [desktop-app-spikes.md](desktop-app-spikes.md) | What was measured before the native app: an Adwaita window under node-gi, one project vs two packages, registry liveness |
| [gjsify-gaps.md](gjsify-gaps.md) | gjsify capabilities this project lacks and how each is worked around — each gap fixed UPSTREAM, never around |
| [plan/webext-submit.md](plan/webext-submit.md) | The plan for `gjsify webext submit`: uploading the built packages to Chrome and Edge from a command, with the review's corrections and the secret names |
| [plan/extension-page-and-stores.md](plan/extension-page-and-stores.md) | The plan for the public pages, the two product pictures, the Epiphany re-measurement and the way into the stores — streams, steps, gates and what only a person can decide |

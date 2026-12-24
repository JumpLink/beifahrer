// Test entry: aggregates every *.test.ts suite (each a default-exported async fn) and runs them
// under @gjsify/unit, on GJS and Node both (`gjsify test`). Keep this list in sync when adding a
// test file — an unlisted suite is a suite that never runs, and it looks exactly like a passing one.
import { run } from '@gjsify/unit';

import features from './unit/core/features.test.ts';
import browserFamily from './unit/core/browser-family.test.ts';
import restrictedHosts from './unit/core/restricted-hosts.test.ts';
import accessCheck from './unit/core/access-check.test.ts';
import versions from './unit/core/versions.test.ts';
import buildProfileTest from './unit/local/build-profile.test.ts';
import withheld from './unit/core/withheld.test.ts';
import oneTimeCode from './unit/core/one-time-code.test.ts';
import find from './unit/core/find.test.ts';
import pageText from './unit/core/page-text.test.ts';
import recipes from './unit/core/recipes.test.ts';
import policy from './unit/core/policy.test.ts';
import protocol from './unit/core/protocol.test.ts';
import ports from './unit/core/ports.test.ts';
import connections from './unit/core/connections.test.ts';
import sessions from './unit/core/sessions.test.ts';
import desktop from './unit/core/desktop.test.ts';
import download from './unit/core/download.test.ts';
import evaluate from './unit/core/evaluate.test.ts';
import keys from './unit/core/keys.test.ts';
import chunks from './unit/core/chunks.test.ts';
import expectRules from './unit/core/expect.test.ts';
import historyRules from './unit/core/history.test.ts';
import httpAuth from './unit/core/http-auth.test.ts';
import networkRules from './unit/core/network.test.ts';
import sourcesRules from './unit/core/sources.test.ts';
import navigate from './unit/core/navigate.test.ts';
import wait from './unit/core/wait.test.ts';
import settle from './unit/core/settle.test.ts';
import verdict from './unit/core/verdict.test.ts';
import refs from './unit/core/refs.test.ts';
import toolbar from './unit/core/toolbar.test.ts';
import shortcut from './unit/core/shortcut.test.ts';
import agents from './unit/core/agents.test.ts';
import agentClaims from './unit/core/agent-claims.test.ts';
import doctor from './unit/core/doctor.test.ts';
import registry from './unit/core/registry.test.ts';
import bridge from './unit/bridge/bridge.test.ts';
import configDir from './unit/bridge/config-dir.test.ts';
import bridgeDesktop from './unit/bridge/desktop.test.ts';
import extensionManifest from './unit/extension/manifest.test.ts';
import extensionStoreListing from './unit/extension/store-listing.test.ts';
import extensionQr from './unit/extension/qr.test.ts';
import extensionIconLooks from './unit/extension/icon-looks.test.ts';
import extensionIconNames from './unit/extension/icon-names.test.ts';
import extensionActivity from './unit/extension/activity.test.ts';
import extensionHistory from './unit/extension/history.test.ts';
import extensionStatus from './unit/extension/status.test.ts';
import extensionGuardOnce from './unit/extension/guard-once.test.ts';
import extensionOpenOptions from './unit/extension/open-options.test.ts';
import extensionSiteLinks from './unit/extension/site-links.test.ts';
import extensionSaves from './unit/extension/saves.test.ts';
import extensionChooserHook from './unit/extension/chooser-hook.test.ts';
import extensionClickCheck from './unit/extension/click-check.test.ts';
import extensionClickSafety from './unit/extension/click-safety.test.ts';
import extensionUploadCheck from './unit/extension/upload-check.test.ts';
import extensionFileVisible from './unit/extension/file-visible.test.ts';
import extensionDerivedRole from './unit/extension/derived-role.test.ts';
import extensionFieldFill from './unit/extension/field-fill.test.ts';
import extensionActProbe from './unit/extension/act-probe.test.ts';
import extensionInflight from './unit/extension/inflight-tracker.test.ts';
import updatesJson from './unit/extension/updates-json.test.ts';
import mcpGate from './unit/mcp/gate.test.ts';
import mcpTools from './unit/mcp/tools.test.ts';
import mcpOutput from './unit/mcp/output.test.ts';
import mcpSaveDir from './unit/mcp/save-dir.test.ts';
import mcpBrowserStart from './unit/mcp/browser-start.test.ts';
import ownTabs from './unit/core/own-tabs.test.ts';
import mcpUploadDir from './unit/mcp/upload-dir.test.ts';
import recipePersonQr from './unit/recipes/person-qr.test.ts';
import recipeRunner from './unit/recipes/runner.test.ts';
import recipeSources from './unit/recipes/sources.test.ts';
import localPairing from './unit/local/pairing.test.ts';
import localPortProbe from './unit/local/port-probe.test.ts';
import registryDir from './unit/registry/registry-dir.test.ts';
import registryStore from './unit/registry/store.test.ts';
import registryPublisher from './unit/registry/publisher.test.ts';
import configCommand from './unit/registry/config.test.ts';
import doctorCommand from './unit/registry/doctor.test.ts';
import i18n from './unit/window/i18n.test.ts';
import catalogParity from './unit/window/catalog-parity.test.ts';
import windowAgentsModel from './unit/window/agents-model.test.ts';
import windowPairingModel from './unit/window/pairing-model.test.ts';
import windowStatusModel from './unit/window/status-model.test.ts';
import windowDiagramModel from './unit/window/diagram-model.test.ts';
import windowAutostartModel from './unit/window/autostart-model.test.ts';
import windowSetupStateModel from './unit/window/setup-state-model.test.ts';
import windowBackgroundModel from './unit/window/background-model.test.ts';
import configEdit from './unit/core/config-edit.test.ts';
import windowSetupApply from './unit/window/setup-apply.test.ts';
import windowSetupModel from './unit/window/setup-model.test.ts';
import windowBrowserModel from './unit/window/browser-model.test.ts';
import windowSafariModel from './unit/window/safari-model.test.ts';
import windowCheckModel from './unit/window/check-model.test.ts';
import windowCheckRun from './unit/window/check-run.test.ts';
import settingsModel from './unit/settings/settings-model.test.ts';
import dispatch from './unit/dispatch.test.ts';
import statusCommand from './unit/registry/status.test.ts';

run({
  features,
  browserFamily,
  accessCheck,
  restrictedHosts,
  versions,
  buildProfileTest,
  withheld,
  find,
  pageText,
  oneTimeCode,
  recipes,
  policy,
  protocol,
  ports,
  connections,
  sessions,
  desktop,
  download,
  evaluate,
  keys,
  chunks,
  expectRules,
  historyRules,
  networkRules,
  httpAuth,
  ownTabs,
  mcpBrowserStart,
  sourcesRules,
  navigate,
  wait,
  settle,
  verdict,
  refs,
  toolbar,
  shortcut,
  agents,
  agentClaims,
  doctor,
  registry,
  bridge,
  bridgeDesktop,
  configDir,
  extensionManifest,
  extensionStoreListing,
  extensionQr,
  extensionIconLooks,
  extensionIconNames,
  extensionActivity,
  extensionHistory,
  extensionStatus,
  extensionGuardOnce,
  extensionOpenOptions,
  extensionSiteLinks,
  extensionSaves,
  extensionChooserHook,
  extensionActProbe,
  extensionFieldFill,
  extensionDerivedRole,
  extensionUploadCheck,
  extensionFileVisible,
  extensionClickSafety,
  extensionClickCheck,
  extensionInflight,
  updatesJson,
  mcpGate,
  mcpTools,
  mcpOutput,
  mcpSaveDir,
  mcpUploadDir,
  recipePersonQr,
  recipeRunner,
  recipeSources,
  localPairing,
  localPortProbe,
  registryDir,
  registryStore,
  registryPublisher,
  statusCommand,
  configCommand,
  doctorCommand,
  i18n,
  catalogParity,
  windowAgentsModel,
  windowPairingModel,
  windowStatusModel,
  windowDiagramModel,
  windowAutostartModel,
  windowSetupStateModel,
  windowBackgroundModel,
  configEdit,
  windowSetupApply,
  windowSetupModel,
  windowBrowserModel,
  windowSafariModel,
  windowCheckModel,
  windowCheckRun,
  settingsModel,
  dispatch,
});

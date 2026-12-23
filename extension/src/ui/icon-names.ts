/** Which symbolic icon stands for what, shared by popup and options so they never disagree. */

import { FEATURE_OF, type Feature, type Method } from '@beifahrer/core';

export const FEATURE_ICON: Record<Feature, string> = {
  tabs: 'view-paged-symbolic',
  read: 'format-justify-left-symbolic',
  outline: 'system-search-symbolic',
  screenshot: 'camera-photo-symbolic',
  download: 'folder-download-symbolic',
  captureSaves: 'document-save-as-symbolic',
  network: 'network-transmit-receive-symbolic',
  fill: 'insert-text-symbolic',
  oneTimeCodes: 'dialog-password-symbolic',
  qrCodes: 'camera-photo-symbolic',
  httpAuth: 'dialog-password-symbolic',
  click: 'input-mouse-symbolic',
  upload: 'document-send-symbolic',
  script: 'utilities-terminal-symbolic',
  open: 'tab-new-symbolic',
  ownTabs: 'web-browser-symbolic',
  manageTabs: 'view-grid-symbolic',
  sessions: 'document-save-symbolic',
};

/** An activity entry shows the icon of the feature its method belongs to. */
export const methodIcon = (method: Method): string => FEATURE_ICON[FEATURE_OF[method]];

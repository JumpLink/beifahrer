/** `browser_start` (ADR 0034): the one tool that works while no browser is connected. */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BridgeStatus } from '@beifahrer/core';

import { BridgeError } from '../../bridge/bridge.ts';
import { startBrowser, startHost, type StartHost } from '../../browser-start.ts';
import { answer, failure } from './tools.ts';

export function registerBrowserTools(
  server: McpServer,
  status: () => Promise<BridgeStatus>,
  host?: StartHost,
): void {
  const startAnswer = answer({
    browser: z.string().describe('The browser this is about'),
    started: z.boolean().describe('False when it was connected already, so nothing was started'),
    connected: z
      .boolean()
      .describe('Its extension is connected to this session; only then do the other tools work'),
    id: z.string().optional().describe('Pass this as `browser` when more than one is connected'),
    note: z.string().optional().describe('What to do when it is not connected'),
  });

  server.registerTool(
    'browser_start',
    {
      title: "Start the person's browser",
      description:
        "Start the person's own browser when it is not running, and wait until it is connected (up to 45 seconds). " +
        'Use it when browsers_list is empty and the task needs a browser. It opens the browser as the person would, with no page of your choice: open pages with tab_open afterwards (newWindow: true for a window of your own). ' +
        'Without `browser` it is their default browser, or the one that has the extension. When one is connected already, nothing is started. ' +
        'It refuses when the person disconnected this session: that is their decision, not a malfunction.',
      inputSchema: {
        browser: z
          .enum(['firefox', 'chromium', 'chrome', 'brave', 'edge', 'safari'])
          .optional()
          .describe('Only when the task needs a certain one'),
      },
      outputSchema: startAnswer.schema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ browser }) => {
      try {
        const res = await startBrowser(host ?? startHost(), status, browser);
        if (!res.ok) throw new BridgeError({ code: 'failed', message: res.message });
        const { ok: _ok, name, ...rest } = res;
        return startAnswer.result({ browser: name, ...rest });
      } catch (err) {
        return failure(err);
      }
    },
  );
}

import { applyReadOnlyGate } from '@gjsify/mcp';
import { describe, expect, it } from '@gjsify/unit';

import { registerTools } from '../../../src/frontends/mcp/tools.ts';
import { createRecorder } from './recorder.ts';

const READ = [
  'browsers_list',
  'tabs_list',
  'tab_active',
  'access_check',
  'page_read',
  'page_outline',
  'page_screenshot',
  'page_download',
  'page_rows',
  'sessions_list',
  'sessions_recently_closed',
  'page_find',
  'page_wait',
  'page_expect',
  'page_network',
  'page_auth_status',
  'page_sources',
  'recipes_list',
  'recipes_for_tab',
];
const WRITE = [
  'browser_start',
  'page_navigate',
  'page_fill',
  'page_enter_code',
  'page_auth_respond',
  'page_click',
  'page_upload',
  'page_capture',
  'page_press',
  'page_select',
  'page_check',
  'page_evaluate',
  'tab_open',
  'tabs_move',
  'tabs_pin',
  'tabs_close',
  'tabs_group',
  'tabs_ungroup',
  'window_create',
  'sessions_save',
  'sessions_restore',
  'sessions_delete',
  'sessions_define',
  'sessions_restore_closed',
  'recipe_run',
];

export default async () => {
  await describe('tool catalogue', async () => {
    await it('exposes only the read tools by default', async () => {
      const rec = createRecorder();
      applyReadOnlyGate(rec.server, false);
      registerTools(rec.server, { bridge: null });
      expect(rec.names().sort()).toEqualArray([...READ].sort());
    });

    await it('adds exactly the write tools when writes are allowed', async () => {
      const rec = createRecorder();
      applyReadOnlyGate(rec.server, true);
      registerTools(rec.server, { bridge: null });
      expect(rec.names().sort()).toEqualArray([...READ, ...WRITE].sort());
    });

    await it("tells the agent that forbidden is the person's decision", async () => {
      const rec = createRecorder();
      applyReadOnlyGate(rec.server, true);
      registerTools(rec.server, { bridge: null });
      for (const name of [
        'tabs_list',
        'access_check',
        'page_read',
        'page_outline',
        'page_navigate',
        'page_fill',
        'page_enter_code',
        'page_click',
        'page_press',
        'page_select',
        'page_check',
        'page_evaluate',
        'page_find',
        'page_wait',
        'page_expect',
        'page_network',
        'page_sources',
        'recipes_for_tab',
        'recipe_run',
        ...WRITE.filter((n) => n.startsWith('tabs_') || n.startsWith('sessions_')),
        'sessions_list',
      ]) {
        expect(rec.find(name)?.description ?? '').toMatch(/not a malfunction/);
      }
    });
  });
};

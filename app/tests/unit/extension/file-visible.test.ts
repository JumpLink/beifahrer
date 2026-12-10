import { describe, expect, it } from '@gjsify/unit';

import { fileFieldListed, type FileFieldFacts } from '../../../../extension/src/file-visible.ts';

const base: FileFieldFacts = { blockedByAttribute: false, rendered: false, parentRendered: true };

export default async () => {
  await describe('fileFieldListed', async () => {
    await it('lists a rendered field', async () => {
      expect(fileFieldListed({ ...base, rendered: true })).toBe(true);
    });

    await it('lists a Dropzone-style field: styled hidden, appended to a rendered <body>', async () => {
      expect(fileFieldListed({ ...base, rendered: false, parentRendered: true })).toBe(true);
    });

    await it('lists a display:none field inside a rendered zone', async () => {
      expect(fileFieldListed(base)).toBe(true);
    });

    await it('refuses a field hidden by an attribute, on itself or an ancestor', async () => {
      expect(fileFieldListed({ ...base, blockedByAttribute: true })).toBe(false);
      expect(fileFieldListed({ ...base, blockedByAttribute: true, rendered: true })).toBe(false);
    });

    await it('refuses a field whose container has no box (a closed dialog)', async () => {
      expect(fileFieldListed({ ...base, parentRendered: false })).toBe(false);
      expect(fileFieldListed({ ...base, parentRendered: null })).toBe(false);
    });
  });
};

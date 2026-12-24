import { describe, expect, it } from '@gjsify/unit';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { manifestFor, type Target } from '../../../../extension/manifest.ts';

/**
 * Chrome and Edge want a reason for every permission a manifest names, and Chrome refuses the
 * submission without one: 0.1.42 added `webRequestAuthProvider`, nobody wrote its reason, and the
 * release found out. `gjsify webext listing --check` cannot see that, because it reads only the
 * reasons and never the manifest.
 */
const reasons = (): string[] => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), '..', 'package.json'), 'utf8')) as {
    gjsify: { webext: { listing: { permissions: Record<string, string> } } };
  };
  return Object.keys(pkg.gjsify.webext.listing.permissions);
};

const PERMISSION_KEYS = [
  'permissions',
  'optional_permissions',
  'host_permissions',
  'optional_host_permissions',
] as const;

const asked = (target: Target): string[] => {
  const manifest = manifestFor(target, { version: '1.2.3' });
  return PERMISSION_KEYS.flatMap((key) => (manifest[key] as string[] | undefined) ?? []);
};

export default async () => {
  await describe('store listing permissions', async () => {
    // Only the two stores that ask. AMO wants no reasons, and Safari has no listing yet.
    for (const target of ['chrome-mv3', 'edge-mv3'] as const) {
      await it(`gives a reason for exactly what ${target} asks for`, async () => {
        const written = reasons();
        const wanted = asked(target);
        expect(wanted.filter((permission) => !written.includes(permission)).join(', ')).toBe('');
        // A reason for a permission that is gone tells the reviewer something untrue.
        expect(written.filter((permission) => !wanted.includes(permission)).join(', ')).toBe('');
      });
    }
  });
};

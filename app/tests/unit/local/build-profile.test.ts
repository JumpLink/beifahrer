import { describe, expect, it } from '@gjsify/unit';

import { BASE_APP_ID, appIdFor, configDir, dirNameFor, registryDir } from '@beifahrer/local';

export default async () => {
  await describe('build profile ids and directory names', async () => {
    await it('the default profile keeps the id and the beifahrer directories', async () => {
      expect(appIdFor('default')).toBe(BASE_APP_ID);
      expect(BASE_APP_ID).toBe('eu.jumplink.beifahrer');
      expect(configDir({ XDG_CONFIG_HOME: '/x/c' }, 'linux', '/h')).toBe('/x/c/beifahrer');
      expect(registryDir({ XDG_RUNTIME_DIR: '/run/u' }, '/tmp', 'u')).toBe('/run/u/beifahrer/sessions');
    });

    await it('the development profile is <id>.Devel with beifahrer-devel directories', async () => {
      const name = dirNameFor('development');
      expect(appIdFor('development')).toBe('eu.jumplink.beifahrer.Devel');
      expect(appIdFor('development', 'eu.jumplink.beifahrer.Devel')).toBe('eu.jumplink.beifahrer.Devel');
      expect(name).toBe('beifahrer-devel');
      expect(configDir({ XDG_CONFIG_HOME: '/x/c' }, 'linux', '/h', name)).toBe('/x/c/beifahrer-devel');
      expect(registryDir({ XDG_RUNTIME_DIR: '/run/u' }, '/tmp', 'u', name)).toBe(
        '/run/u/beifahrer-devel/sessions',
      );
      expect(registryDir({}, '/tmp', 'u', name)).toBe('/tmp/beifahrer-devel-u/sessions');
    });

    await it('an explicit BEIFAHRER_REGISTRY_DIR still wins in a development build', async () => {
      expect(registryDir({ BEIFAHRER_REGISTRY_DIR: '/r' }, '/tmp', 'u', 'beifahrer-devel')).toBe('/r');
    });
  });
};

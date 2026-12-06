/**
 * The build profile (`GJSIFY_PROFILE=development` / `gjsify build --profile development`) as the
 * local state needs it: which app id and which directory name this build owns, so a development
 * bridge never shares settings, token or session registry with the installed one. Pure, no `gi://`.
 *
 * A mirror of `@gjsify/adwaita-app`'s `profile.ts` on purpose: that barrel imports `gi://`, which
 * this package must not. Both read the same CLI define.
 */

declare const __GJSIFY_PROFILE__: string | undefined;
declare const __GJSIFY_APP_VERSION__: string | undefined;

export type BuildProfile = 'default' | 'development';

export const BASE_APP_ID = 'eu.jumplink.beifahrer';
export const BASE_DIR_NAME = 'beifahrer';

export const buildProfile: BuildProfile =
  typeof __GJSIFY_PROFILE__ !== 'undefined' && __GJSIFY_PROFILE__ === 'development'
    ? 'development'
    : 'default';

/** The version the CLI derived (git describe under development), if this is a CLI build. */
export const builtVersion: string | undefined =
  typeof __GJSIFY_APP_VERSION__ === 'undefined' ? undefined : __GJSIFY_APP_VERSION__;

/** `<id>.Devel` under development, `id` itself otherwise. */
export function appIdFor(profile: BuildProfile, id: string = BASE_APP_ID): string {
  return profile === 'development' && !id.endsWith('.Devel') ? `${id}.Devel` : id;
}

/** `beifahrer-devel` under development, `beifahrer` otherwise. */
export function dirNameFor(profile: BuildProfile): string {
  return profile === 'development' ? `${BASE_DIR_NAME}-devel` : BASE_DIR_NAME;
}

export const APP_ID_NOW = appIdFor(buildProfile);
export const DIR_NAME_NOW = dirNameFor(buildProfile);

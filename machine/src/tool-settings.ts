// Settings that let tools in containers fetch through Scry, and Git use the logins of the person.
//
// Tools encrypt HTTPS themselves, and nobody here can pass that on or add a login to it.
// With these settings they send a plain request, which never leaves the browser, and
// Scry or the gateway makes the real one over HTTPS. See docs/networking.md.

import { SILENT } from './git-requests.ts';

const SCRY = 'http://scry/https';

const EVERYWHERE = {
  npm_config_registry: `${SCRY}/registry.npmjs.org/`,
  PIP_INDEX_URL: `${SCRY}/pypi.org/simple/`,
  PIP_TRUSTED_HOST: 'scry',
  UV_DEFAULT_INDEX: `${SCRY}/pypi.org/simple/`,
  GOPROXY: `${SCRY}/proxy.golang.org`,
  GOSUMDB: `sum.golang.org ${SCRY}/sum.golang.org`,
};

/** On an ordinary web page, Scry only reaches sites that let pages read from them. */
const ON_A_PAGE = {
  ...EVERYWHERE,
  // After each installation, npm asks about known vulnerabilities, and the registry does not let pages do that.
  npm_config_audit: 'false',
};

/** The extension reaches every site. */
const IN_THE_EXTENSION = {
  ...EVERYWHERE,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${SCRY}/.insteadOf`,
  GIT_CONFIG_VALUE_0: 'https://',
};

export type Place = 'page' | 'extension';

export interface ToolSettings {
  place: Place;
  /** cauldron-bridge is on: tools then reach every site themselves. */
  bridge: boolean;
  /** Git servers where Cauldron signs in. See git-requests.ts. */
  gitHosts?: readonly string[];
}

/**
 * Adds the settings to the environment of a program that starts. What the image or
 * the user has set stays as it is.
 */
export function addToolSettings(env: readonly string[], { place, bridge, gitHosts = [] }: ToolSettings): string[] {
  const all = gitHosts.length ? addGitSettings(env, gitHosts) : [...env];
  if (bridge) return all;
  const names = new Set(env.map((entry) => entry.slice(0, entry.indexOf('=')).toLowerCase()));
  const settings = Object.entries(place === 'page' ? ON_A_PAGE : IN_THE_EXTENSION).filter(([name]) => {
    // git numbers its settings, so ours could only be mixed with others by accident.
    return !names.has(name.toLowerCase()) && !(name.startsWith('GIT_CONFIG_') && names.has('git_config_count'));
  });
  return [...all, ...settings.map(([name, value]) => `${name}=${value}`)];
}

/**
 * Git then speaks to these servers without encryption, also where a repository has an address for SSH.
 *
 * `GIT_CONFIG_COUNT` is the documented way for this. But only Git 2.31 and later know it, and a script that sets
 * it would lose ours. `git -c` uses this variable, and adds to it. Tried with Git 2.24, 2.32 and 2.56.
 */
function addGitSettings(env: readonly string[], hosts: readonly string[]): string[] {
  const settings = hosts.flatMap((host) => [`https://${host}/`, `ssh://git@${host}/`, ...(host.includes(':') ? [] : [`git@${host}:`])]
    .map((address) => `url.http://${host}/.insteadOf=${address}`));
  // Whoever starts Git like this expects no question. The words are those of Git Credential Manager.
  const isSilent = env.some((entry) => /^GCM_INTERACTIVE=(0|false|never)$/i.test(entry));
  if (isSilent) settings.push(...hosts.map((host) => `http.http://${host}/.extraHeader=${SILENT}: 1`));
  const text = settings.map((setting) => `'${setting}'`).join(' ');
  const known = env.find((entry) => entry.startsWith(`${GIT_SETTINGS}=`));
  return known ? env.map((entry) => (entry === known ? `${known} ${text}` : entry)) : [...env, `${GIT_SETTINGS}=${text}`];
}

const GIT_SETTINGS = 'GIT_CONFIG_PARAMETERS';

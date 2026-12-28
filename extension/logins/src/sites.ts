// What we know about Git servers and registries: what people call them, and where they make tokens.

import type { LoginWant } from '@cauldron/api-client';
import { named } from './marks.ts';

/** Somebody can sign in for these. */
export type SignInWant = Extract<LoginWant, { kind: 'git' | 'registry' }>;

export interface Site {
  /**
   * What people call it. Only the real GitHub is "GitHub": a stranger's server can say anything about itself, and
   * begin with the same letters.
   */
  name: string;
  isGitHub: boolean;
  /** Where people make a token there, with everything filled in that the address can say. */
  tokenPage?: string;
  /** What to do on that page. */
  tokenSteps?: string;
  /** The server only looks at the token, and takes any name with it. */
  anyAccount?: string;
}

const TOKEN_NAME = 'Cauldron';
const DAYS = 90;

export function siteOf(wants: SignInWant): Site {
  return wants.kind === 'git' ? gitServer(wants) : registry(wants.site);
}

function gitServer({ site, repository, realm }: Extract<LoginWant, { kind: 'git' }>): Site {
  // Without encryption, others can read the login on its way. Then `http://` is a part of the site, and people see it.
  const origin = site.includes('://') ? site : `https://${site}`;
  const is = (name: string) => new RegExp(`(^|\\.)${name}\\.`, 'i').test(`${new URL(origin).host}.`) || realm?.toLowerCase() === name;
  const page = (path: string, values: Record<string, string>) => `${origin}${path}?${new URLSearchParams(values)}`;
  const known = { name: site, isGitHub: false };

  if (site === 'github.com') {
    const [owner, name] = repository.split('/');
    const values = { name: `${TOKEN_NAME} ${name ?? ''}`.trim().slice(0, 40), ...(owner && { target_name: owner }), expires_in: String(DAYS), contents: 'write', workflows: 'write', pull_requests: 'write' };
    return {
      name: 'GitHub',
      isGitHub: true,
      tokenPage: page('/settings/personal-access-tokens/new', values),
      tokenSteps: `At GitHub, under ${named('Repository access')}, choose ${named('Only select repositories')}${repository && ` and ${repository}`}. Then press ${named('Generate token')} there and paste the token here.`,
      anyAccount: 'x-access-token',
    };
  }
  if (is('github')) {
    return { ...known, tokenPage: page('/settings/tokens/new', { description: TOKEN_NAME, scopes: 'repo,workflow' }), tokenSteps: GENERATE, anyAccount: 'x-access-token' };
  }
  if (is('gitlab')) {
    return {
      ...known,
      ...(site === 'gitlab.com' && { name: 'GitLab' }),
      tokenPage: page('/-/user_settings/personal_access_tokens', { name: TOKEN_NAME, scopes: 'read_repository,write_repository' }),
      tokenSteps: `Press ${named('Create')} there and paste the token here.`,
      anyAccount: 'oauth2',
    };
  }
  if (site === 'bitbucket.org') return { ...known, name: 'Bitbucket', tokenPage: 'https://id.atlassian.com/manage-profile/security/api-tokens' };
  if (site === 'codeberg.org') return { ...known, name: 'Codeberg', tokenPage: `${origin}/user/settings/applications` };
  if (is('gitea') || is('forgejo')) return { ...known, tokenPage: `${origin}/user/settings/applications` };
  return known;
}

const GENERATE = `Press ${named('Generate token')} there and paste the token here.`;

function registry(site: string): Site {
  if (site === 'docker.io') return { name: 'Docker Hub', isGitHub: false, tokenPage: 'https://app.docker.com/settings/personal-access-tokens' };
  // It only takes tokens of the older kind, and any name with them.
  if (site === 'ghcr.io') {
    const values = new URLSearchParams({ description: TOKEN_NAME, scopes: 'write:packages' });
    return { name: 'ghcr.io', isGitHub: false, tokenPage: `https://github.com/settings/tokens/new?${values}`, tokenSteps: GENERATE, anyAccount: 'x-access-token' };
  }
  return { name: site, isGitHub: false };
}

/** Whose token it is. GitHub lets web pages read its answers. Undefined if nobody could find out. */
export async function accountAtGitHub(token: string, get: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const answer = await get('https://api.github.com/user', { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, cache: 'no-store' });
    return answer.ok ? ((await answer.json()) as { login: string }).login : undefined;
  } catch {
    return undefined;
  }
}

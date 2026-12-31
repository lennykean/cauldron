// What a project may use, in words: the lines of the engine, and the logins, variables and files that somebody has
// allowed. They are one list for people, although the engine keeps them in two places.

import type { AccessLine, AccessState, EnvironmentNeed, Login, LoginAsker, LoginPermission, LoginProject, Logins, ProjectAccess } from '@cauldron/api-client';

export interface AccessRow extends Omit<AccessLine, 'covers' | 'id'> {
  id: string;
  covers: string;
  /** What `LoginStore.forbid` needs. Without it, `id` is that of a line of the engine. */
  login?: { id: string; at?: string };
  /** What somebody has to know after they have taken it back. */
  after?: string;
}

export interface AccessSection {
  id: AccessLine['section'];
  title: string;
  /** What counts for all of its rows. */
  note?: string;
  rows: AccessRow[];
}

/** `takenBack` are rows from before. They stay as long as somebody looks at the page, so that nothing jumps away. */
export function sectionsOf({ project, lines }: ProjectAccess, { logins }: Pick<Logins, 'logins'>, takenBack: readonly AccessRow[] = []): AccessSection[] {
  const settings = logins.filter(({ isSecret }) => !isSecret).map(({ name }) => name);
  const allowed = logins.flatMap((login) => login.permissions.filter((permission) => permission.project.id === project.id).map((permission) => rowOf(login, permission)));
  const gone = takenBack.filter(({ id }) => !allowed.some((row) => row.id === id));
  const docker = lines.find(({ id }) => id === 'containers/docker');
  const rows: AccessRow[] = [
    ...lines.map((line) => ({
      ...line,
      // The line above should not look like more than it is.
      covers: line.id === 'agents/change' && docker?.state === 'always' ? `${line.covers}. While Use Docker is on Always, agents can do this without asking` : (line.covers ?? ''),
    })),
    ...[...allowed, ...gone].sort((a, b) => a.what.localeCompare(b.what, 'en') || a.id.localeCompare(b.id)),
  ];
  const section = (id: AccessLine['section'], title: string, note?: string): AccessSection => ({ id, title, note, rows: rows.filter((row) => row.section === id) });
  return [
    section('agents', 'Agents'),
    // Cauldron cannot tell an agent from somebody who types.
    section('programs', 'Programs', 'Includes agents and your own terminals'),
    section('projects', 'Other environments'),
    section('logins', 'Logins'),
    section('files', 'Variables and files', settings.length ? `For all environments: ${settings.join(', ')}` : undefined),
  ];
}

function rowOf(login: Login, { project, at, mayWrite, gives, used }: LoginPermission): AccessRow {
  const { kind, name, site } = login;
  const isLogin = kind === 'git' || kind === 'registry' || kind === 'ssh';
  const state: AccessState = 'always';
  return {
    id: `${login.id} ${at ?? ''}`,
    login: { id: login.id, ...(at !== null && { at }) },
    section: isLogin ? 'logins' : 'files',
    what: kind === 'ssh' ? `SSH key ${name}` : isLogin ? (site ?? name) : name,
    covers: coversOf(login, { at, mayWrite, gives }),
    state,
    // The next `git push` asks again, and so does the next start, if the project needs the variable.
    states: ['asks', state],
    used: used && { time: used.time, by: used.asker },
    ...(gives && { after: afterOf(login, project) }),
  };
}

export function coversOf({ kind, name, site, repository }: Login, { at, mayWrite, gives }: Pick<LoginPermission, 'at' | 'mayWrite' | 'gives'>): string {
  // The login itself can be a token for one repository.
  const place = (at && site && at.startsWith(`${site}/`) ? at.slice(site.length + 1) : at) ?? repository ?? 'everything';
  const has = gives ? ', can be copied by programs' : '';
  switch (kind) {
    case 'git':
      return `${mayWrite ? 'Read and push' : 'Read'} ${place} as ${name}${has}`;
    case 'registry':
      return `${mayWrite ? 'Pull and push' : 'Pull'} ${place} as ${name}${has}`;
    case 'ssh':
      return at === 'sign:git' ? 'Sign commits' : at?.startsWith('SHA256:') ? `Sign in to the server with the key ${at}` : at ? `Sign in to ${at}` : 'Sign in everywhere';
    case 'variable':
      return 'Read';
    case 'file':
      return mayWrite ? 'Read and change' : 'Read';
  }
}

/** Nobody can take back what a program has read. */
export function afterOf({ kind, site }: Login, { name }: LoginProject): string {
  const has = kind === 'variable' ? `Running programs of ${name} still have it, and others` : `Programs of ${name}`;
  return `${has} may have kept a copy: ${site ? `replace it at ${site}` : 'replace it'} to be safe.`;
}

export interface Wish {
  /** `~/.npmrc` */
  name: string;
  /** What stands after the name. */
  text: string;
  /** Somebody has given it since they look at the page. */
  isGiven: boolean;
}

/** The container of the project has it at once: a variable in what somebody starts from now on, and a file everywhere. */
const GIVEN: Record<EnvironmentNeed['kind'], string> = {
  variable: 'Given. New terminals have it, other containers after a restart.',
  file: 'Given. Other containers need a restart.',
};

/** What a project could use, and does not have. Those that somebody has just `given` stay, and say from when on they count. */
export function wishesOf(needs: readonly EnvironmentNeed[], given: ReadonlySet<string>): Wish[] {
  return needs.flatMap((need) => {
    const isGiven = given.has(need.name) && need.state === 'allowed';
    if (!isGiven && !['missing', 'offered', 'skipped'].includes(need.state)) return [];
    return { name: need.name, isGiven, text: isGiven ? GIVEN[need.kind] : textOf(need) };
  });
}

const textOf = ({ isOptional, why, from }: EnvironmentNeed): string => `${isOptional ? 'Optional' : 'Missing'}, ${why.trim().replace(/\.$/, '') || `from ${from ?? '.cauldron'}`}`;

/** `by Claude Code`, `by git push` */
export const byWhom = ({ agent, command, container }: LoginAsker): string => `by ${agent ?? (command || container)}`;

export interface RefusedRow {
  id: string;
  what: string;
  reason: string;
  time: number;
  by: LoginAsker;
}

/** What programs of the project have not got, the newest first. */
export function refusedOf({ project, refused }: ProjectAccess, { refusals }: Pick<Logins, 'refusals'>): RefusedRow[] {
  const tried = refused.map(({ request, reason, by, time, count }) => ({ what: `${request}${count > 1 ? ` (${count} times)` : ''}`, reason, time, by }));
  const said = refusals.filter(({ asker }) => asker.project?.id === project.id).map(({ asker, time }) => ({ what: asker.command || asker.container, reason: 'You said no', time, by: asker }));
  return [...tried, ...said].sort((a, b) => b.time - a.time).map((row, i) => ({ ...row, id: `${row.time} ${row.what} ${i}` }));
}

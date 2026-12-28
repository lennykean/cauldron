// What a question says.

import type { AccessState, Login, LoginAsker, LoginQuestion, LoginWant, OtherThing } from '@cauldron/api-client';
import { computer } from '../../../desktop/src/model/computer.ts';
import { code } from './marks.ts';
import { siteOf } from './sites.ts';

/** "`git push` in shop-dev needs it." or "Claude Code needs it for `git push` in shop-dev." */
export function sentence({ command, container, startedBy, agent }: LoginAsker, does: string): string {
  const starter = agent ?? (startedBy && code(startedBy));
  return starter ? `${starter} ${does} for ${code(command)} in ${container}.` : `${code(command)} in ${container} ${does}.`;
}

/** As people write it. The engine knows whose home folder that is. */
export const pathOf = (path: string): string => path.replace(/^\/root(?=\/|$)/, '~');

export interface Words {
  /** What would happen, as a question: "Push to github.com/acme/shop as ada?" */
  title: string;
  /** What the project gets, and what it can do with that. */
  text: string;
}

/** What an agent or another program wants to do with a container. The first button says it again. */
export function wordsForAct({ act, what, command }: Extract<LoginWant, { kind: 'act' }>, project: string): Words & { does: string } {
  switch (act) {
    case 'create':
      return { title: `Start a container from ${what} in ${project}?`, text: '', does: 'Start' };
    case 'start':
      return { title: `Start ${what}?`, text: '', does: 'Start' };
    case 'stop':
      return { title: `Stop ${what}?`, text: '', does: 'Stop' };
    case 'restart':
      return { title: `Restart ${what}?`, text: '', does: 'Restart' };
    case 'remove':
      return { title: `Remove ${what}?`, text: `Files changed inside the container${command?.includes(' -v ') ? ' and its unnamed volumes' : ''} are lost.`, does: 'Remove' };
    case 'run':
      return { title: `Run this in ${what}?`, text: '', does: 'Run' };
    case 'other':
      return { title: `Allow this in ${project}?`, text: '', does: 'Allow' };
  }
}

/** Somebody has clicked on Access, or an extension of the editor pretends that. */
export function wordsForAccess({ id, what, covers, state }: Extract<LoginWant, { kind: 'access' }>, project: string): Words {
  const asksFirst: Partial<Record<AccessState, string>> = { asks: ` Asks each time${id === 'containers/docker' ? ', also in your own terminals' : ''}.` };
  const text = `${covers ? `${covers}.` : ''}${asksFirst[state] ?? ''}`.trim();
  if (id === 'containers/docker') return { title: `Let programs in ${project} use Docker${state === 'always' ? ' without asking' : ''}?`, text };
  if (id === 'agents/change') return { title: `Let agents change containers of ${project}${state === 'always' ? ' without asking' : ''}?`, text };
  if (id === 'agents/see') return { title: `Let agents see what you do in ${project}?`, text };
  if (id === 'programs/questions') return { title: `Let ${project} ask you again?`, text: 'Blocked after you said no three times.' };
  if (id === 'projects/everything') return { title: `Let ${project} use everything in Cauldron?`, text };
  if (state === 'asks') return { title: `Let ${project} ask to use ${what}?`, text: '' };
  return wordsForProject(project, what);
}

/** What a program wants of another project. For a port, nobody knows which program it is. */
export function wishFor(asker: LoginAsker, { kind, name }: OtherThing): string {
  if (kind === 'port') return `${asker.container} wants to connect to port ${name} of this ${computer}.`;
  return sentence(asker, `wants the ${kind} ${code(name)}`);
}

export function wordsForProject(project: string, other: string): Words {
  return { title: `Let ${project} use ${other}?`, text: `Programs in ${project} can then read, copy and change the files, secrets, logins and containers of ${other}.` };
}

/** The key stays outside of the container, and what it opens does not. */
export const usesKey = ({ project, container }: LoginAsker): string => `Programs in ${project?.name ?? container} can do there what you can, but do not see the key.`;

/** For a question about something that is there already. If several logins fit, somebody chooses one. */
export function wordsFor({ asker, wants, logins }: Pick<LoginQuestion, 'asker' | 'wants' | 'logins'>): Words {
  const only: Login | undefined = logins.length === 1 ? logins[0] : undefined;
  const whose = asker.project?.name ?? asker.container;
  const as = only ? ` as ${only.name}` : '';
  const given = (what: string, does = 'read and copy') => `Programs in ${whose} can ${does} ${what}.`;
  const signsIn = `Programs in ${whose} do not see the login.`;

  switch (wants.kind) {
    case 'git': {
      const place = wants.repository ? `${wants.site}/${wants.repository}` : wants.site;
      return { title: `${wants.write ? 'Push to' : 'Read'} ${place}${as}?`, text: wants.gives ? given('the login') : signsIn };
    }
    case 'registry':
      return { title: `${wants.write ? 'Push' : 'Pull'} ${wants.repository} ${wants.write ? 'to' : 'from'} ${siteOf(wants).name}${as}?`, text: signsIn };
    case 'ssh': {
      const key = `your SSH key${only ? ` ${only.name}` : ''}`;
      if (wants.isSignature) return { title: `Sign something with ${key}?`, text: `Programs in ${whose} can sign commits and files in your name, but do not see the key.` };
      if (wants.site) return { title: `Sign in to ${wants.site}${wants.account ? ` as ${wants.account}` : ''} with ${key}?`, text: usesKey(asker) };
      const server = wants.serverKey ? `Unknown server key: ${code(wants.serverKey)}.` : 'The program did not name the server.';
      return { title: `Sign in to an unknown server with ${key}?`, text: `${server} ${usesKey(asker)}` };
    }
    case 'variable':
      return { title: `Let ${whose} read your variable ${code(wants.name)}?`, text: given('the value') };
    case 'file': {
      if (!wants.program) return { title: `Let ${whose} ${wants.write ? 'read and change' : 'read'} your ${pathOf(wants.path)}?`, text: given('these files', wants.write ? 'read, copy and change' : undefined) };
      const [first] = [...(only?.permissions ?? [])].sort((a, b) => a.since - b.since);
      return { title: `Use your login for ${wants.program} in ${whose}, too?`, text: `${first ? `Signed in from ${first.project.name}. ` : ''}${given('the login')}` };
    }
    case 'act':
    case 'access':
    case 'project':
    case 'needs':
    case 'unlock':
    case 'text':
      throw new Error(`Questions of the kind ${wants.kind} have their own words`);
  }
}

// The `cauldron` MCP server exposes editor tools and optional container tools for one agent session.

import { containerTools, type Containers } from './containers.ts';
import type { Editor, Problem } from './editor.ts';
import type { Answer } from './marks.ts';
import { McpServer, type Tool } from './mcp.ts';

/** Where agents find it, at the port of the editor. */
export const MCP_PATH = '/mcp';
export const SESSION_HEADER = 'x-cauldron-session';
export const AGENT_HEADER = 'x-cauldron-agent';

export interface Session {
  id: string;
  /** What people call the agent. */
  agent: string;
}

const INSTRUCTIONS = `You work in a container of Cauldron, and a person looks at the same files in an editor. When they say "this", "here" or "this line", look_at_editor says what they mean. When you explain code, show_marks puts numbers at the lines, and you can use the same numbers in your text. Your project has other containers, too: for them, use the tools for containers and not the docker command. The person is asked before you change something there. If they say no, do not try it in another way.`;

const MOST_MARKS = 30;
const MOST_PROBLEMS = 100;

/** The server for one session. `show` puts marks into the editor. `maySee` rejects if agents may not see the editor. */
export function cauldronServer(editor: Editor, { id, agent }: Session, show: (answer: Omit<Answer, 'id'>) => void | Promise<void>, containers?: Containers, maySee?: () => Promise<void>): McpServer {
  const whole = (path: string) => (path.startsWith('/') ? path : `${editor.folders[0]}/${path.replace(/^\.\//, '')}`);

  const tools: Tool[] = [
    {
      name: 'look_at_editor',
      title: 'Look at the editor',
      description: 'What the person sees in the editor right now: the file in front, the lines on the screen with changes that are not saved yet, what is selected, and the other open files.',
      isSight: true,
      isReading: true,
      input: { properties: {} },
      async call() {
        const [view, selection, files] = [editor.view(), editor.selection(), editor.files()];
        const others = files.filter(({ path }) => path !== view?.path);
        const parts: string[] = [];
        if (view) {
          const { path, first, lines, count, isChanged } = view;
          parts.push(`${path} is in front${isChanged ? ', with changes that are not saved' : ''}. It has ${count} lines. On the screen:`, numbered(lines, first));
          if (selection?.path === path) {
            const { start, end, text } = selection;
            parts.push(text ? `Selected, from line ${start.line + 1} to line ${end.line + 1}:\n${text}` : `The cursor is in line ${start.line + 1}. Nothing is selected.`);
          }
        } else parts.push('No file is in front.');
        if (others.length) parts.push(`Other open files:\n${others.map(({ path, isChanged }) => `${path}${isChanged ? ' (not saved)' : ''}`).join('\n')}`);
        return parts.join('\n\n');
      },
    },
    {
      name: 'read_problems',
      title: 'Read problems',
      description: 'The errors and warnings that the editor has found, of compilers and linters. They are only complete for files that are open.',
      isSight: true,
      isReading: true,
      input: { properties: { path: { type: 'string', description: 'Only of this file. Without it, of all files.' } } },
      async call({ path }) {
        const problems = editor.problems(path === undefined ? undefined : whole(String(path)));
        if (!problems.length) return 'The editor has found no problems.';
        const more = problems.length - MOST_PROBLEMS;
        return [...problems.slice(0, MOST_PROBLEMS).map(inLine), ...(more > 0 ? [`and ${more} more`] : [])].join('\n');
      },
    },
    {
      name: 'show_marks',
      title: 'Point at lines',
      description: 'Points at lines of code in the editor of the person. Each mark is a number at a line, with a short text after it. The person walks through them in your order, so begin where they should look first. Pass all marks of an answer in one call: the next call takes their place. The files do not change.',
      isSight: true,
      input: {
        properties: {
          title: { type: 'string', description: 'What the marks show together, in a few words' },
          marks: {
            type: 'array',
            minItems: 1,
            maxItems: MOST_MARKS,
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'The file, absolute or from the folder of the project' },
                line: { type: 'integer', minimum: 1, description: 'The number of the line, from 1' },
                text: { type: 'string', description: 'What there is to see, in at most 80 characters' },
              },
              required: ['path', 'line', 'text'],
            },
          },
        },
        required: ['title', 'marks'],
      },
      async call({ title, marks: wanted }) {
        if (!Array.isArray(wanted) || !wanted.length) throw new Error('There are no marks');
        if (wanted.length > MOST_MARKS) throw new Error(`Nobody looks at ${wanted.length} marks. Choose at most ${MOST_MARKS}.`);
        const files = new Map<string, Promise<string[]>>();
        const marks = await Promise.all(
          wanted.map(async (one: Record<string, unknown>, i) => {
            const [path, line] = [whole(String(one.path)), Number(one.line)];
            if (!files.has(path)) files.set(path, editor.read(path));
            const lines = await files.get(path)!.catch(() => Promise.reject(new Error(`Mark ${i + 1}: there is no file ${path}`)));
            const code = lines[line - 1];
            if (code === undefined) throw new Error(`Mark ${i + 1}: ${path} has only ${lines.length} lines, and not ${one.line}`);
            return { number: i + 1, path, line: line - 1, text: oneLine(one.text), code };
          }),
        );
        await show({ session: id, agent, title: oneLine(title), time: Date.now(), marks });
        return `The person can see them now:\n${marks.map(({ number, path, line, code }) => `${number}. ${path}:${line + 1}: ${code.trim()}`).join('\n')}`;
      },
    },
    ...(containers ? containerTools(containers) : []),
  ];
  return new McpServer({ name: 'cauldron', version: '1.0.0', tools, instructions: INSTRUCTIONS, mayCall: async ({ isSight }) => (isSight ? maySee?.() : undefined) });
}

const oneLine = (text: unknown) => String(text ?? '').replace(/\s+/g, ' ').trim();

const numbered = (lines: readonly string[], first: number) => lines.map((line, i) => `${first + i + 1}\t${line}`).join('\n');

const inLine = ({ path, start, severity, message, source, code }: Problem) => {
  const by = [source, code].filter(Boolean).join(' ');
  return `${path}:${start.line + 1}:${start.character + 1}: ${severity}: ${message}${by ? ` (${by})` : ''}`;
};

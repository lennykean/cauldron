#!/usr/bin/env node
/**
 * A stand-in for the models that coding agents talk to, so that tests need no account and no
 * internet. It answers as Anthropic's Messages, OpenAI's Responses and Chat Completions, and
 * Google's Gemini do, and what it says is written down below.
 *
 *     node model.ts [--port 4000] [--host 127.0.0.1] [--speed 1] [--log FILE] [--last FILE] [--scripts FILE]
 *
 * The harnesses find it through the variables for the address of their API. It needs Node 22.18
 * or later and nothing else, so it can run in a container next to them.
 *
 * What it does depends on the last thing that the person has written, see `scripts`. A script is
 * a list of steps: something to say, or a tool to use. It takes the tools that the harness
 * offers, whatever their names are. A file with other scripts is JSON in the same form, with `when`
 * as a text: `[{ "when": "shipping", "steps": [{ "say": "Hello" }] }]`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

/** One thing that the model does. */
type Step =
  | { say: string }
  | { think: string }
  | { run: string; why: string }
  | { read: string }
  | { write: string; text: string }
  /** Whole lines. */
  | { edit: string; from: string; to: string }
  | { ask: string; answers: Record<string, string> }
  /** A tool of an MCP server. Each harness puts the name of the server before it in its own way. */
  | { use: string; with?: Record<string, unknown> };

/** The first script whose words are in the prompt. Everything up to a tool is one answer. */
const scripts: { when: RegExp; steps: Step[] }[] = [
  {
    when: /\bgreeting\b/i,
    steps: [
      { say: 'I will look at the greeting first.' },
      { read: 'greeting.js' },
      { say: 'The name is missing. I will add it.' },
      { edit: 'greeting.js', from: "const greeting = 'Hello';", to: "const greeting = 'Hello, Cauldron';" },
      { say: 'Now I will run it.' },
      { run: 'node greeting.js', why: 'Runs the changed file' },
      { say: 'It says "Hello, Cauldron" now. I changed one line in `greeting.js`.' },
    ],
  },
  {
    when: /\bnew file\b/i,
    steps: [
      { write: 'notes.md', text: '# Notes\n\n- Written by the stand-in for a model.\n' },
      { say: 'I have written `notes.md`.' },
    ],
  },
  {
    when: /\brun\b[^`]*`([^`]+)`/i,
    steps: [{ run: '$1', why: 'What you have asked for' }, { say: 'That is what it printed.' }],
  },
  {
    when: /\bpoint\b/i,
    steps: [
      { use: 'look_at_editor' },
      { use: 'show_marks', with: { title: 'How the greeting gets out', marks: [
        { path: 'greeting.js', line: 2, text: 'This line prints it' },
        { path: 'greeting.js', line: 1, text: 'This is where the text comes from' },
      ] } },
      { say: 'Mark 1 prints the greeting, and mark 2 is where it comes from.' },
    ],
  },
  {
    when: /start a helper from (\S+)/i,
    steps: [
      { use: 'list_containers' },
      { use: 'make_container', with: { image: '$1', name: 'helper', command: 'echo I am ready; sleep 1000' } },
      { use: 'read_logs', with: { container: 'greeter-helper' } },
      { say: 'The helper is there.' },
    ],
  },
  {
    when: /ask the helper `([^`]+)`/i,
    steps: [{ use: 'run_in_container', with: { container: 'greeter-helper', command: '$1' } }, { say: 'That was the helper.' }],
  },
  {
    when: /stop the helper/i,
    steps: [{ use: 'change_container', with: { container: 'greeter-helper', action: 'stop' } }, { say: 'The helper has stopped.' }],
  },
  {
    when: /\blong\b/i,
    steps: [{
      say: Array.from({ length: 40 }, (_, line) =>
        `${line + 1}. A line of a long answer, which has to move upwards without flicker.`).join('\n'),
    }],
  },
];

/** For everything else. */
const answer: Step[] = [{
  say: 'Hello from the stand-in. I am not a model: I only say what is written in `tests/agents/model.ts`. '
    + 'Ask me to change the greeting, to write a new file, or to run a command in `backticks`.',
}];

interface Tool {
  name: string;
  /** JSON schema of its arguments. Undefined for tools that take a text. */
  schema?: Schema;
}

interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  enum?: unknown[];
}

/** What the four APIs have in common. */
interface Request {
  /** The last text of the person. */
  prompt: string;
  /** How many tools have answered since then. */
  results: number;
  tools: Tool[];
  folder: string;
}

/** What the model answers: texts and the use of tools. */
type Part = { text: string } | { thought: string } | { tool: string; args: Record<string, unknown> } | { tool: string; input: string };

const { values: options } = parseArgs({
  options: {
    port: { type: 'string', default: '4000' },
    host: { type: 'string', default: '127.0.0.1' },
    // How fast it speaks. 0 says everything at once.
    speed: { type: 'string', default: '1' },
    log: { type: 'string' },
    // Gets the whole last request that came with a prompt or a result.
    last: { type: 'string' },
    scripts: { type: 'string' },
  },
});
const speed = Number(options.speed);
if (options.scripts) {
  const others: { when: string; steps: Step[] }[] = JSON.parse(readFileSync(options.scripts, 'utf8'));
  scripts.unshift(...others.map(({ when, steps }) => ({ when: new RegExp(when, 'i'), steps })));
}

/** The tools of the harnesses for each kind of step, the best one first. */
const NAMES = {
  run: ['Bash', 'bash', 'exec_command', 'shell_command', 'shell', 'run_shell_command'],
  read: ['Read', 'read', 'read_file', 'view'],
  write: ['Write', 'write', 'write_file', 'create'],
  edit: ['Edit', 'edit', 'replace', 'str_replace'],
};

/** Gives each argument that the tool needs what fits its name. */
function fill(tool: Tool, known: Record<string, unknown>): Record<string, unknown> {
  const { properties = {}, required = [] } = tool.schema ?? {};
  const args: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(properties)) {
    const key = name.toLowerCase().replaceAll('_', '');
    const found = Object.keys(known).find((words) => words.split(' ').includes(key));
    if (found) args[name] = [schema.type].flat().includes('array') ? ['bash', '-lc', known[found]] : known[found];
    else if (required.includes(name)) args[name] = schema.enum?.[0] ?? ({ boolean: false, number: 0, integer: 0, array: [], object: {} } as Record<string, unknown>)[[schema.type].flat()[0] ?? ''] ?? '-';
  }
  return args;
}

function use(step: Step, { tools, folder }: Request): Part {
  const find = (names: string[]) => names.map((name) => tools.find((tool) => tool.name === name)).find(Boolean);
  const at = (path: string) => (path.startsWith('/') ? path : `${folder}/${path}`);
  if ('say' in step) return { text: step.say };
  if ('think' in step) return { thought: step.think };
  if ('run' in step) {
    const tool = find(NAMES.run);
    if (!tool) return { text: `I would run \`${step.run}\`, but have no tool for it.` };
    return { tool: tool.name, args: fill(tool, { 'command cmd': step.run, 'description explanation justification': step.why, 'workdir dirpath directory': folder }) };
  }
  if ('read' in step) {
    const tool = find(NAMES.read);
    if (tool) return { tool: tool.name, args: fill(tool, { 'filepath path absolutepath': at(step.read) }) };
    return use({ run: `cat ${step.read}`, why: 'Reads the file' }, { tools, folder } as Request);
  }
  if ('ask' in step) {
    const options = Object.entries(step.answers).map(([label, description]) => ({ label, description }));
    const tool = tools.find(({ name }) => name === 'AskUserQuestion');
    if (!tool) return { text: `${step.ask} ${Object.keys(step.answers).join(' or ')}?` };
    return { tool: tool.name, args: { questions: [{ question: step.ask, header: 'Choice', options, multiSelect: false }] } };
  }
  if ('use' in step) {
    const tool = tools.find(({ name }) => name.endsWith(step.use));
    return tool ? { tool: tool.name, args: step.with ?? {} } : { text: `I would use ${step.use}, but do not have it.` };
  }
  const patch = tools.find(({ name }) => name === 'apply_patch');
  if ('write' in step) {
    const tool = find(NAMES.write);
    if (tool) return { tool: tool.name, args: fill(tool, { 'filepath path': at(step.write), 'content filetext contents': step.text }) };
    if (!patch) return use({ run: `printf %s ${quote(step.text)} > ${step.write}`, why: 'Writes the file' }, { tools, folder } as Request);
    return apply(patch, `*** Add File: ${step.write}\n${step.text.replace(/\n$/, '').replace(/^/gm, '+')}`);
  }
  const tool = find(NAMES.edit);
  if (tool) {
    return { tool: tool.name, args: fill(tool, {
      'filepath path': at(step.edit), 'oldstring oldstr': step.from, 'newstring newstr': step.to, 'instruction description': `Changes ${step.edit}`,
    }) };
  }
  if (!patch) return use({ run: `sed -i ${quote(`s/${step.from}/${step.to}/`)} ${step.edit}`, why: 'Changes the file' }, { tools, folder } as Request);
  return apply(patch, `*** Update File: ${step.edit}\n@@\n${step.from.replace(/^/gm, '-')}\n${step.to.replace(/^/gm, '+')}`);
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Codex takes the patch as a text, others as an argument. */
function apply(tool: Tool, change: string): Part {
  const input = `*** Begin Patch\n${change}\n*** End Patch`;
  if (!tool.schema?.properties) return { tool: tool.name, input };
  return { tool: tool.name, args: { [Object.keys(tool.schema.properties)[0]!]: input } };
}

/** What comes next, after all that has happened since the person has written something. */
function respond(request: Request): Part[] {
  const script = scripts.find(({ when }) => when.test(request.prompt));
  const match = script?.when.exec(request.prompt);
  const steps = (script?.steps ?? answer).map((step) =>
    'run' in step ? { ...step, run: step.run.replace('$1', () => match?.[1] ?? '') }
      : 'use' in step ? { ...step, with: Object.fromEntries(Object.entries(step.with ?? {}).map(([key, value]) => [key, value === '$1' ? match?.[1] : value])) }
      : step);
  const parts: Part[] = [];
  let used = 0;
  for (const step of steps) {
    const isTool = !('say' in step) && !('think' in step);
    if (used === request.results) parts.push(use(step, request));
    if (isTool && ++used > request.results) break;
  }
  return parts.length ? parts : [{ text: 'Done.' }];
}

/** Pieces of a text as models send them: a few letters at a time. */
async function* pieces(text: string): AsyncGenerator<string> {
  for (const piece of text.match(/\s*\S{1,7}/g) ?? [text]) {
    if (speed > 0) await sleep(25 / speed);
    yield piece;
  }
  const rest = /\s+$/.exec(text);
  if (rest) yield rest[0];
}

/** The working folder, which all harnesses write somewhere into their instructions. */
function folderIn(text: string): string {
  return /(?:[Ww]orking directory|<cwd>|current working directory|Workspace [Dd]irector(?:y|ies)|working directory is)[:\s]*(?:is[:\s]*)?(?:\n\s*-?\s*)?`?(\/[^\s<`"\\]*)/.exec(text)?.[1]?.replace(/[.,]$/, '') ?? process.cwd();
}

let count = 0;
const id = (kind: string) => `${kind}_${String(++count).padStart(8, '0')}`;

/** Server-sent events. */
function events(response: ServerResponse): (data: unknown, event?: string) => void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  return (data, event) => response.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
};

/** Harnesses put texts of their own around what the person has written. */
const own = (text: string) => text
  .replace(/<(system-reminder|environment_context|user_instructions|session_context|INSTRUCTIONS|current_datetime|reminder)>[\s\S]*?<\/\1>/g, '')
  .trim();

// Anthropic: Claude Code, and opencode.
async function messages(body: any, response: ServerResponse): Promise<void> {
  let prompt = '';
  let results = 0;
  for (const { role, content } of body.messages ?? []) {
    if (role !== 'user') continue;
    const answered = Array.isArray(content) ? content.filter(({ type }: any) => type === 'tool_result').length : 0;
    const text = own(textOf(Array.isArray(content) ? content.filter(({ type }: any) => type === 'text') : content));
    // After an interrupt, the next prompt comes together with the tool that was not finished.
    if (answered && !text.includes('[Request interrupted')) results += answered;
    else if (text) [prompt, results] = [text, 0];
  }
  const tools = (body.tools ?? []).map(({ name, input_schema }: any) => ({ name, schema: input_schema }));
  const parts = answerFor(body, { prompt, results, tools, folder: folderIn(textOf(body.system) + JSON.stringify(body.messages)) });
  const usage = { input_tokens: 1200, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const message = { id: id('msg'), type: 'message', role: 'assistant', model: body.model, content: [] as any[], stop_reason: null, stop_sequence: null, usage };
  const blocks = parts.map((part) => {
    if ('text' in part) return { type: 'text', text: part.text };
    if ('thought' in part) return { type: 'thinking', thinking: part.thought, signature: 'c3RhbmQtaW4=' };
    return { type: 'tool_use', id: id('toolu'), name: part.tool, input: 'args' in part ? part.args : { input: part.input } };
  });
  const stop = blocks.some(({ type }) => type === 'tool_use') ? 'tool_use' : 'end_turn';
  if (!body.stream) {
    json(response, { ...message, content: blocks, stop_reason: stop, usage: { ...usage, output_tokens: 60 } });
    return;
  }
  const send = events(response);
  const say = (data: { type: string } & Record<string, unknown>) => send(data, data.type);
  say({ type: 'message_start', message });
  for (const [index, block] of blocks.entries()) {
    const empty = block.type === 'text' ? { ...block, text: '' }
      : block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { ...block, input: {} };
    say({ type: 'content_block_start', index, content_block: empty });
    const delta = (value: unknown) => say({ type: 'content_block_delta', index, delta: value });
    if ('text' in block) for await (const text of pieces(block.text as string)) delta({ type: 'text_delta', text });
    else if ('thinking' in block) {
      for await (const thinking of pieces(block.thinking as string)) delta({ type: 'thinking_delta', thinking });
      delta({ type: 'signature_delta', signature: block.signature });
    } else for await (const partial_json of pieces(JSON.stringify(block.input))) delta({ type: 'input_json_delta', partial_json });
    say({ type: 'content_block_stop', index });
  }
  say({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { ...usage, output_tokens: 60 } });
  say({ type: 'message_stop' });
  response.end();
}

// OpenAI's Responses: Codex.
async function responses(body: any, response: ServerResponse): Promise<void> {
  let prompt = '';
  let results = 0;
  const input = typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : body.input ?? [];
  for (const item of input) {
    if (/_output$/.test(item.type ?? '')) results++;
    else if ((item.type ?? 'message') === 'message' && item.role === 'user') {
      const text = own(textOf(item.content));
      if (text && !text.startsWith('<') && !text.startsWith('# AGENTS.md')) [prompt, results] = [text, 0];
    }
  }
  const tools = (body.tools ?? []).map((tool: any) => ({ name: tool.name ?? tool.type, schema: tool.parameters }));
  const parts = answerFor(body, { prompt, results, tools, folder: folderIn(`${body.instructions}\n${JSON.stringify(input)}`) });
  const output: any[] = [];
  const base = { id: id('resp'), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, output, parallel_tool_calls: false, tools: [] };
  const usage = { input_tokens: 1200, input_tokens_details: { cached_tokens: 0 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1260 };
  const send = events(response);
  let sequence_number = 0;
  const say = (type: string, data: Record<string, unknown>) => send({ type, sequence_number: sequence_number++, ...data }, type);
  say('response.created', { response: { ...base, status: 'in_progress' } });
  for (const [output_index, part] of parts.entries()) {
    if ('text' in part) {
      const item = { id: id('msg'), type: 'message', role: 'assistant', status: 'in_progress', content: [] as any[] };
      const place = { item_id: item.id, output_index, content_index: 0 };
      say('response.output_item.added', { output_index, item });
      say('response.content_part.added', { ...place, part: { type: 'output_text', text: '', annotations: [] } });
      for await (const delta of pieces(part.text)) say('response.output_text.delta', { ...place, delta });
      say('response.output_text.done', { ...place, text: part.text });
      const content = { type: 'output_text', text: part.text, annotations: [] };
      say('response.content_part.done', { ...place, part: content });
      output.push({ ...item, status: 'completed', content: [content] });
    } else if ('thought' in part) {
      continue;
    } else if ('input' in part) {
      const item = { id: id('ctc'), type: 'custom_tool_call', status: 'in_progress', call_id: id('call'), name: part.tool, input: '' };
      say('response.output_item.added', { output_index, item });
      for await (const delta of pieces(part.input)) say('response.custom_tool_call_input.delta', { item_id: item.id, output_index, delta });
      say('response.custom_tool_call_input.done', { item_id: item.id, output_index, input: part.input });
      output.push({ ...item, status: 'completed', input: part.input });
    } else {
      const item = { id: id('fc'), type: 'function_call', status: 'in_progress', call_id: id('call'), name: part.tool, arguments: '' };
      const args = JSON.stringify(part.args);
      say('response.output_item.added', { output_index, item });
      for await (const delta of pieces(args)) say('response.function_call_arguments.delta', { item_id: item.id, output_index, delta });
      say('response.function_call_arguments.done', { item_id: item.id, output_index, arguments: args });
      output.push({ ...item, status: 'completed', arguments: args });
    }
    say('response.output_item.done', { output_index, item: output.at(-1) });
  }
  say('response.completed', { response: { ...base, status: 'completed', usage } });
  response.end();
}

// OpenAI's Chat Completions: opencode and Copilot, with a provider of one's own.
async function completions(body: any, response: ServerResponse): Promise<void> {
  let prompt = '';
  let results = 0;
  for (const { role, content } of body.messages ?? []) {
    if (role === 'tool') results++;
    const text = own(textOf(content));
    if (role === 'user' && text) [prompt, results] = [text, 0];
  }
  const tools = (body.tools ?? []).map((tool: any) => ({ name: tool.function?.name, schema: tool.function?.parameters }));
  const parts = answerFor(body, { prompt, results, tools, folder: folderIn(JSON.stringify(body.messages).replaceAll('\\n', '\n')) });
  const base = { id: id('chatcmpl'), created: Math.floor(Date.now() / 1000), model: body.model };
  const usage = { prompt_tokens: 1200, completion_tokens: 60, total_tokens: 1260 };
  const calls = parts.flatMap((part) => ('tool' in part
    ? [{ id: id('call'), type: 'function', function: { name: part.tool, arguments: JSON.stringify('args' in part ? part.args : { input: part.input }) } }] : []));
  const finish_reason = calls.length ? 'tool_calls' : 'stop';
  const text = parts.flatMap((part) => ('text' in part ? [part.text] : [])).join('\n\n');
  if (!body.stream) {
    json(response, { ...base, object: 'chat.completion', usage, choices: [{ index: 0, finish_reason, message: { role: 'assistant', content: text, tool_calls: calls.length ? calls : undefined } }] });
    return;
  }
  const send = events(response);
  const say = (delta: unknown, reason: string | null = null) =>
    send({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }] });
  say({ role: 'assistant', content: '' });
  for await (const content of pieces(text)) say({ content });
  for (const [index, call] of calls.entries()) {
    say({ tool_calls: [{ index, ...call, function: { ...call.function, arguments: '' } }] });
    for await (const piece of pieces(call.function.arguments)) say({ tool_calls: [{ index, function: { arguments: piece } }] });
  }
  say({}, finish_reason);
  send({ ...base, object: 'chat.completion.chunk', choices: [], usage });
  send('[DONE]');
  response.end();
}

// Google: Gemini CLI.
async function generate(body: any, model: string, response: ServerResponse, isStream: boolean): Promise<void> {
  let prompt = '';
  let results = 0;
  for (const { role, parts } of body.contents ?? []) {
    if (role !== 'user') continue;
    const answered = parts.filter((part: any) => part.functionResponse).length;
    const text = own(textOf(parts));
    if (answered) results += answered;
    else if (text) [prompt, results] = [text, 0];
  }
  const tools = (body.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? [])
    .map((tool: any) => ({ name: tool.name, schema: tool.parametersJsonSchema ?? tool.parameters }));
  const folder = folderIn(`${textOf(body.systemInstruction?.parts)}\n${JSON.stringify(body.contents)?.replaceAll('\\n', '\n')}`);
  const parts = answerFor(body, { prompt, results, tools, folder });
  const usageMetadata = { promptTokenCount: 1200, candidatesTokenCount: 60, totalTokenCount: 1260 };
  const part = (piece: Part) => ('text' in piece ? { text: piece.text }
    : 'thought' in piece ? { text: piece.thought, thought: true }
      : { functionCall: { id: id('call'), name: piece.tool, args: 'args' in piece ? piece.args : { input: piece.input } } });
  const whole = (content: unknown[], finishReason?: string) =>
    ({ candidates: [{ index: 0, content: { role: 'model', parts: content }, finishReason }], usageMetadata, modelVersion: model, responseId: 'stand-in' });
  if (!isStream) {
    json(response, whole(parts.map(part), 'STOP'));
    return;
  }
  const send = events(response);
  for (const piece of parts) {
    if ('text' in piece) for await (const text of pieces(piece.text)) send(whole([{ text }]));
    else send(whole([part(piece)]));
  }
  send(whole([{ text: '' }], 'STOP'));
  response.end();
}

/** Harnesses also ask for titles and summaries, as JSON or as text. Those have no tools. */
function answerFor(body: any, request: Request): Part[] {
  log(`   prompt ${JSON.stringify(request.prompt.slice(0, 200))}, ${request.results} results, in ${request.folder}, tools: ${request.tools.map(({ name }) => name).join(' ')}`);
  if (request.tools.length) return respond(request);
  const schema = body.output_config?.format?.schema ?? body.text?.format?.schema ?? body.generationConfig?.responseJsonSchema
    ?? body.generationConfig?.responseSchema ?? body.response_format?.json_schema?.schema;
  if (!schema) return [{ text: 'A greeting' }];
  return [{ text: JSON.stringify(example(schema)) }];
}

/** Anything that a schema allows. */
function example(schema: any): unknown {
  if (schema.enum) return schema.enum[0];
  const type = String([schema.type].flat()[0] ?? 'string').toLowerCase();
  if (type === 'object') return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, inner]) => [name, example(inner)]));
  if (type === 'array') return [];
  return ({ boolean: false, number: 1, integer: 1, null: null } as Record<string, unknown>)[type] ?? 'A greeting';
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function log(line: string): void {
  if (options.log) appendFileSync(options.log, `${line}\n`);
  else console.log(line);
}

async function read(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { pathname } = new URL(request.url!, 'http://model');
  const body = await read(request);
  log(`${request.method} ${request.url} ${body.model ?? ''}`);
  if (options.last && body.tools?.length) writeFileSync(options.last, JSON.stringify(body));
  if (request.method === 'POST') {
    if (pathname.endsWith('/messages')) return messages(body, response);
    if (pathname.endsWith('/messages/count_tokens')) return json(response, { input_tokens: 1200 });
    if (pathname.endsWith('/responses')) return responses(body, response);
    if (pathname.endsWith('/chat/completions')) return completions(body, response);
    const google = /\/models\/([^/:]+):(\w+)$/.exec(pathname);
    if (google?.[2] === 'countTokens') return json(response, { totalTokens: 1200 });
    if (google) return generate(body, google[1]!, response, google[2] === 'streamGenerateContent');
  }
  if (pathname.endsWith('/models')) return json(response, { object: 'list', data: [{ id: 'stand-in', object: 'model', type: 'model', display_name: 'Stand-in' }], models: [] });
  return json(response, { type: 'error', error: { type: 'not_found_error', message: `The stand-in does not know ${pathname}` } }, 404);
}

const server = createServer((request, response) => {
  serve(request, response).catch((error) => {
    log(`   failed: ${error.stack}`);
    response.destroy();
  });
});
server.listen(Number(options.port), options.host, () => {
  const { port } = server.address() as { port: number };
  console.log(`The stand-in for a model answers at http://${options.host}:${port}`);
});

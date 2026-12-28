// A small stand-in for the editor. It opens views in tabs, connects them to the engine, and does
// what they ask for. The address says what to show: `?theme=light-2026#container/{"container":"web"}`.

import { CauldronClient, DockerClient, serveMessages, type Channel, type Message } from '@cauldron/api-client';
import { bridgeCommand, NOTHING_UNSAVED } from '@cauldron/shared';
import {
  applyAgentPreferencesMutation,
  DEFAULT_HARNESS_ADAPTERS,
  type AgentPreferences,
} from '../../../editor/web/agent-preferences.ts';
import { bridgeInstaller } from '../../../editor/web/bridge-installer.ts';
import { formatStorageSaveError } from '../../../editor/web/opfs-versioned-store.ts';
import { stageOf, withOption } from '../model/bridge.ts';
import type { Action, FromView, Shown, ToView } from '../protocol.ts';
import type { Pc } from '../simulation/pc.ts';
import { updateHomeDefaults } from '../views/settings/home-defaults.ts';
import { hasPreviews, startEngine } from './engine.ts';
import { applyTheme, loadTheme, themeNames } from './themes.ts';

interface Tab {
  shown: Shown;
  frame: HTMLIFrameElement;
  button: HTMLButtonElement;
  channel: Channel;
}

const address = new URL(location.href);
let theme = { name: address.searchParams.get('theme') ?? 'dark-2026', ...(await loadTheme(address.searchParams.get('theme') ?? 'dark-2026')) };
const isPlain = address.searchParams.has('plain');
if (isPlain) document.documentElement.dataset.plain = '';

const bar = document.body.appendChild(document.createElement('nav'));
const main = document.body.appendChild(document.createElement('main'));
const news = document.body.appendChild(document.createElement('output'));
const picker = bar.appendChild(document.createElement('select'));
for (const name of themeNames) picker.append(new Option(name, name, name === theme.name, name === theme.name));
picker.addEventListener('change', async () => {
  theme = { name: picker.value, ...(await loadTheme(picker.value)) };
  for (const target of [window, ...tabs.map(({ frame }) => frame.contentWindow!)]) applyTheme(target, theme.name, theme);
});
applyTheme(window, theme.name, theme);

const tabs: Tab[] = [];
/** The same token as long as the page is there, so that the same command works again. */
const bridge = { token: crypto.randomUUID(), wasOn: false, options: [] as string[] };
let localAgentPrefs: AgentPreferences = { harnesses: {}, commands: [] };
let localAgentPrefsVersion = 0;
const engine = startEngine(address.searchParams);
const connection = engine.then(({ connection }) => connection);
const ready = engine.then(({ ready }) => ready);
ready.catch(report);
/** For tests, and for the console of the browser. */
void engine.then(({ connection, person, pc }) => Object.assign(window, { docker: new DockerClient(connection), cauldron: new CauldronClient(connection), person: person && new CauldronClient(person), pc }));
void engine.then(({ pc }) => pc && picker.before(switchFor(pc)));

/** The project that the window works in. */
let place: string | undefined;

const home = hasPreviews && !address.searchParams.has('docker') ? location.origin : undefined;

/** Everything that the views have asked the editor to do. */
const done: Action[] = [];
/** For tests: holds engine responses whose request path contains `held` until `release()` is called. */
let held: { match: string; queue: (() => void)[] } | undefined;
const hold = (match: string): (() => void) => {
  const entry = { match, queue: [] as (() => void)[] };
  held = entry;
  return () => {
    if (held === entry) held = undefined;
    for (const send of entry.queue.splice(0)) send();
  };
};
Object.assign(window, {
  done,
  ready,
  hold,
  show: open,
  // Called by view.html, before it draws anything.
  prepare: (view: Window) => applyTheme(view, theme.name, theme),
});

/** Two views with the same parameters are the same tab. Also the name of what it remembers. */
const keyOf = ({ view, params }: Shown) => JSON.stringify([view, view === 'bridge' ? {} : params]);

function open(shown: Shown): void {
  const known = tabs.find((tab) => keyOf(tab.shown) === keyOf(shown));
  if (known) {
    if (shown.view === 'bridge') known.shown = shown;
    choose(known);
    // The editor gives it the keyboard, too.
    known.frame.focus();
    return show(known);
  }
  const frame = document.createElement('iframe');
  frame.src = './view.html';
  const button = document.createElement('button');
  button.textContent = shown.view;
  const post = (message: ToView) => frame.contentWindow?.postMessage(message, location.origin);
  const paths = new Map<number, string>();
  const channel: Channel = {
    send: (message) => {
      const deliver = () => post({ type: 'engine', message });
      if (held && paths.get(message.id)?.includes(held.match)) held.queue.push(deliver);
      else deliver();
      if (message.type === 'end' || message.type === 'error') paths.delete(message.id);
    },
    close: () => {},
    onMessage: () => {},
    onClose: () => {},
  };
  const onViewMessage = (message: Message) => {
    if (message.type === 'request') paths.set(message.id, message.path);
    else if (message.type === 'cancel') paths.delete(message.id);
    channel.onMessage(message);
  };
  const tab: Tab = { shown, frame, button, channel: { ...channel, onMessage: onViewMessage } };
  tabs.push(tab);
  button.addEventListener('click', () => choose(tab));
  picker.before(button);
  main.append(frame);
  void connection.then((engine) => serveMessages(channel, engine), report);
  choose(tab);
}

/** Says what to show, and what the view has asked to remember. */
function show({ shown, frame }: Tab): void {
  const state = JSON.parse(sessionStorage.getItem(keyOf(shown)) ?? 'null') ?? undefined;
  const isWindows = navigator.userAgent.includes('Windows');
  const command = bridge.wasOn ? bridge.options.reduce(withOption, bridgeCommand(location.origin, { token: bridge.token }, isWindows)) : undefined;
  void connection.then(() => frame.contentWindow?.postMessage({ ...shown, type: 'show', state, home, bridgeCommand: command, environment: place } satisfies ToView, location.origin));
}

function close(tab: Tab): void {
  const index = tabs.indexOf(tab);
  tabs.splice(index, 1);
  sessionStorage.removeItem(keyOf(tab.shown));
  tab.frame.remove();
  tab.button.remove();
  if (!tab.frame.hidden && tabs.length > 0) choose(tabs[Math.min(index, tabs.length - 1)]!);
}

function choose(tab: Tab): void {
  for (const each of tabs) {
    each.frame.hidden = each !== tab;
    each.button.ariaSelected = String(each === tab);
  }
  const { view, params } = tab.shown;
  history.replaceState(null, '', `#${view}/${encodeURIComponent(JSON.stringify(view === 'bridge' ? {} : params))}`);
}

addEventListener('message', ({ data, source }: MessageEvent<FromView>) => {
  const tab = tabs.find(({ frame }) => frame.contentWindow === source);
  if (!tab) return;
  if (data.type === 'engine') tab.channel.onMessage(data.message);
  else if (data.type === 'title') tab.button.textContent = data.title;
  else if (data.type === 'remember') sessionStorage.setItem(keyOf(tab.shown), JSON.stringify(data.state));
  else if (data.type === 'ready') {
    show(tab);
    // The editor does the same.
    if (!tab.frame.hidden) tab.frame.focus();
  }
  // There is no editor here, so nothing can be unsaved; local agent preferences stay in memory for standalone preview.
  else if (data.type === 'ask') {
    let answer: unknown = NOTHING_UNSAVED;
    const reply = (answer?: unknown) => tab.frame.contentWindow?.postMessage({ type: 'answer', id: data.id, answer } satisfies ToView, location.origin);
    if (data.question === 'updateHomeDefaults') {
      void connection.then(client => updateHomeDefaults(new CauldronClient(client), data.with)).then(reply, () => reply());
      return;
    }
    if (data.question === 'bridgeInstaller') {
      if (tab.shown.view !== 'bridge' && tab.shown.view !== 'settings') return reply();
      void bridgeInstaller(data.with.download).then(reply, () => reply());
      return;
    }
    if (data.question === 'environmentSettings') {
      answer = { saveEverything: false };
    } else if (data.question === 'updateEnvironmentSettings' || data.question === 'browserExtension' || data.question === 'previewTasks') {
      answer = undefined;
    } else if (data.question === 'agentPreferences') {
      answer = {
        version: localAgentPrefsVersion,
        seq: localAgentPrefsVersion,
        preferences: localAgentPrefs,
        adapters: DEFAULT_HARNESS_ADAPTERS,
      };
    } else if (data.question === 'updateAgentPreferences') {
      try {
        const createdId = data.with.kind === 'addCommand' ? crypto.randomUUID() : undefined;
        localAgentPrefs = applyAgentPreferencesMutation(
          localAgentPrefs,
          data.with,
          DEFAULT_HARNESS_ADAPTERS,
          createdId ? () => createdId : undefined,
        );
        localAgentPrefsVersion++;
        const savedCommandId =
          data.with.kind === 'addCommand'
            ? createdId
            : data.with.kind === 'updateCommand'
              ? data.with.id
              : undefined;
        answer = {
          ok: true,
          version: localAgentPrefsVersion,
          seq: localAgentPrefsVersion,
          ...(savedCommandId !== undefined ? { savedCommandId } : {}),
          preferences: localAgentPrefs,
          adapters: DEFAULT_HARNESS_ADAPTERS,
        };
      } catch (error) {
        answer = {
          ok: false,
          version: localAgentPrefsVersion,
          seq: localAgentPrefsVersion,
          preferences: localAgentPrefs,
          adapters: DEFAULT_HARNESS_ADAPTERS,
          error: formatStorageSaveError(error),
        };
      }
    }
    reply(answer);
  }
  else if (data.type === 'do') {
    const { type: _, ...action } = data;
    perform(action, tab);
  }
});

function perform(action: Action, from: Tab): void {
  done.push(action);
  if (action.action === 'open') open({ view: action.view, params: action.params } as Shown);
  else if (action.action === 'close') close(from);
  else if (action.action === 'work' && !action.apart) work(action);
  // Tests only look at what was asked for.
  else if (action.action === 'browse') isPlain || window.open(action.address, '_blank', 'noopener');
  else if (action.action === 'notify') news.textContent = action.text;
  else if (action.action === 'bridge') void useBridge(action).catch(report);
  else news.textContent = `The editor would do this: ${JSON.stringify(action)}`;
}

/** Everything in the window is about this project now, or about all containers, so all views hear of it. */
function work({ environment, container }: Extract<Action, { action: 'work' }>): void {
  place = environment;
  if (environment) open({ view: 'project', params: { project: environment } });
  else if (container) open({ view: 'container', params: { container } });
  else open({ view: 'containers', params: {} });
  tabs.forEach(show);
}

async function useBridge(action: Extract<Action, { action: 'bridge' }>): Promise<void> {
  const { network } = new CauldronClient(await connection);
  if (!action.on) {
    bridge.options = [];
    return network.useBridge(null);
  }
  bridge.wasOn = true;
  if (action.option) bridge.options.push(action.option);
  const isOn = stageOf((await network.inspect()).bridge) === 'on';
  if (action.address || !isOn) await network.useBridge(action.address ?? { token: bridge.token });
  open({ view: 'bridge', params: {} });
}

/** Starts and ends cauldron-bridge, as somebody would in a terminal. */
function switchFor(pc: Pc): HTMLElement {
  const label = document.createElement('label');
  const input = label.appendChild(document.createElement('input'));
  input.type = 'checkbox';
  input.addEventListener('change', () => (input.checked ? pc.startBridge() : pc.stopBridge()));
  label.append('cauldron-bridge runs');
  return label;
}

function report(error: unknown): void {
  news.textContent = error instanceof Error ? error.message : String(error);
}

const [, view = 'containers', params] = /^#(\w+)(?:\/(.*))?$/.exec(location.hash) ?? [];
open({ view, params: params ? JSON.parse(decodeURIComponent(params)) : {} } as Shown);

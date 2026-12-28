// What a view and the place where it runs say to each other. The container tools show the views in
// webviews of VS Code. The page in this folder shows them without VS Code.
//
// All messages are plain objects that can be cloned.

import type { Message } from '@cauldron/api-client';
import type { Unsaved, WorkPlace } from '@cauldron/shared';
import type {
  AgentPreferencesMutation, HarnessAdapterMetadata, VersionedAgentPreferences,
} from '../../editor/web/agent-preferences-model.ts';

export type ContainerTab = 'logs' | 'processes' | 'statistics' | 'configuration';

/** The views, and what each one shows. A container, image, volume or network is a name or an ID. */
export interface ViewParams {
  /** All containers, with what they use now. The editor begins with it if there is no project. */
  containers: Record<never, never>;
  /** A live view of the container network: everything that runs, and how it is connected. */
  map: Record<never, never>;
  container: { container: string; tab?: ContainerTab };
  /** The containers of one project, and while it is being made, what happens to each of them. */
  project: { project: string };
  /** What all containers of a project write, together. */
  logs: { project: string };
  image: { image: string };
  /** Searches for images and pulls them. */
  pull: { image?: string; search?: string };
  /**
   * Runs an image, or another container with the options of one that there is. `image` can also be a
   * whole command. With `start`, it runs at once.
   */
  run: { image?: string; start?: boolean; container?: string; search?: string };
  /** Other variables and ports for a container that exists. */
  change: { container: string };
  /** What the programs of a project may use, and what they have tried in vain. */
  access: { project: string };
  /** All logins, variables and files of the person, with who may use them. `find` is the ID or the path of the one to show. */
  logins: { find?: string };
  volume: { volume: string };
  network: { network: string };
  /**
   * `find` sets the initial filter. `ask` opens the removal prompt for the named project.
   * `all` preselects reclaimable items even if used this week, except those currently in use.
   */
  space: { find?: string; ask?: string; all?: boolean };
  /** The moments that the machine has saved. Works in a narrow place too. */
  timeline: Record<never, never>;
  /** What a published port answers. While the project starts, it shows how far that is. */
  preview: { address: string; project?: string };
  /** The optional launch choice from Settings applies only to the open Bridge view. */
  bridge: { installedPath?: boolean };
  settings: Record<never, never>;
}

export type ViewName = keyof ViewParams;

export type Shown = { [Name in ViewName]: { view: Name; params: ViewParams[Name] } }[ViewName];

export type Action =
  /** Another view, in its own tab. */
  | ({
      action: 'open';
      /** In the group to the right, next to this view. */
      beside?: boolean;
      /** Set by the host: somebody works elsewhere by now, and goes on typing there. */
      keepsFocus?: boolean;
    } & Shown)
  | { action: 'close' }
  /**
   * The window goes to a project, or to any other container, and everything in it is about that one. With `apart`,
   * in a new tab of the browser. Without a name, the window is about all containers again.
   */
  | { action: 'work'; environment?: string; container?: string; apart?: boolean }
  /**
   * A new shell in the container, or with `attach` the program that it runs, as in `docker run -it`. With
   * `command`, another program than a shell, and the terminal has its `name`. Without a container, it is Cauldron's
   * own terminal, with the commands `cauldron` and `docker`.
   */
  | { action: 'terminal'; container?: string; attach?: boolean; command?: string[]; name?: string }
  /** Open the workspace task picker, or repeat the start offered to this Preview. */
  | { action: 'task'; container: string; startup?: string }
  /** Files in the editor: a folder opens in the explorer, and a file in a tab. Lines and columns begin with 1. */
  | { action: 'files'; /** Cauldron's own home folder. */ home?: boolean; container?: string; volume?: string; path?: string; line?: number; column?: number }
  /**
   * The browser, outside of the editor. A published port opens there as a preview, at an address of Cauldron. With
   * `onPc`, cauldron-bridge has opened it on this PC too, and the view leaves the address as it is. In the web page,
   * the preview opens in both cases.
   */
  | { action: 'browse'; address: string; onPc?: boolean }
  /** The editor's list of extensions, with only these: their IDs. Nothing installs them. */
  | { action: 'extensions'; ids: string[] }
  | { action: 'rename'; environment: string }
  /** The editor must ask for confirmation before removal. */
  | { action: 'remove'; kind: 'container' | 'image' | 'volume' | 'network' | 'environment'; id: string }
  /**
   * Turns cauldron-bridge on or off, which lets containers reach everything outside. The editor has a token for it,
   * and shows the view `bridge` with the command to start it. `address` is for one that runs already. `option` lets
   * containers reach something in the user's own network. The command has it until somebody turns the bridge off.
   */
  | { action: 'bridge'; on: true; address?: { token: string; url?: string }; option?: string }
  | { action: 'bridge'; on: false }
  /** Opens Backup and restore after confirmation. */
  | { action: 'save-everything' }
  /** The window of Cauldron asks for what somebody has to type or confirm. No view gets to see a secret. */
  | ({ action: 'logins' } & LoginTask)
  | { action: 'copy'; text: string }
  /** Puts a command into the terminal, and leaves it to the user to run it. With `runs`, it runs at once, in a new terminal. */
  | { action: 'type'; command: string; runs?: boolean }
  | { action: 'notify'; kind: 'info' | 'error'; text: string };

/** What somebody does with their logins and secrets. A file that no project may use has a path, and no ID. */
export type LoginTask =
  | { task: 'add'; kind: 'login' | 'ssh' | 'variable' | 'file' }
  | { task: 'replace' | 'remove'; id: string }
  | { task: 'replace' | 'remove'; path: string }
  | { task: 'unlock' }
  | { task: 'protect' };

// The bridge passes the model's plain data and mutations through unchanged.
export type {
  AgentPreferences as AgentPreferencesData,
  HarnessPreference as HarnessPreferenceData,
  SavedAgentCommand as SavedAgentCommandData,
} from '../../editor/web/agent-preferences-model.ts';
export type HarnessAdapterInfo = HarnessAdapterMetadata;
export type AgentPreferencesMutationData = AgentPreferencesMutation;

interface AgentPreferencesMessage extends VersionedAgentPreferences {
  adapters: readonly HarnessAdapterInfo[];
}

export interface AgentPreferencesAnswer extends AgentPreferencesMessage {
  error?: string;
}

export type AgentPreferencesUpdateAnswer = AgentPreferencesMessage & (
  | { ok: true; savedCommandId?: string }
  | { ok: false; error: string }
);

export interface EnvironmentSettingsData {
  automaticCheckpoints: boolean;
  checkpointIntervalMinutes: number;
  resumeOnStartup: boolean;
}

export interface CheckpointPreferences {
  version: number;
  settings: EnvironmentSettingsData;
}

export interface EnvironmentSettingsAnswer {
  saveEverything: boolean;
  /** Present only when the host supports full checkpoints and the preferences were readable. */
  checkpoints?: CheckpointPreferences;
  error?: string;
}

export type EnvironmentSettingsUpdateAnswer = ({ ok: true } & CheckpointPreferences) | { ok: false; error: string };

export type BrowserExtensionStatus = 'detected' | 'available' | 'unavailable';
export type BridgeTarget = 'macos' | 'windows-x64' | 'linux-x64' | 'linux-arm64';

/** What only the editor knows. */
export interface Questions {
  /** Only for the current project. A startup key belongs to this view and this start of the environment. */
  previewTasks: { with: { container: string }; answer: { startup?: string } };
  browserExtension: { with: { download?: boolean }; answer: BrowserExtensionStatus };
  /** Only an explicit download hands a verified installer to the browser. */
  bridgeInstaller: {
    with: { download?: BridgeTarget };
    answer: { targets: BridgeTarget[]; preferred?: BridgeTarget; result?: 'downloaded' | 'failed' };
  };
  updateHomeDefaults: {
    with: { kind: 'variable' | 'file'; names: string[]; previous: string[] | null };
    answer: { ok: true } | { ok: false; error: string };
  };
  environmentSettings: { with: Record<never, never>; answer: EnvironmentSettingsAnswer };
  updateEnvironmentSettings: { with: Partial<EnvironmentSettingsData>; answer: EnvironmentSettingsUpdateAnswer };
  /** What is not saved in the windows that work there, or what still is not after saving. */
  unsaved: { with: { place: WorkPlace; save?: boolean }; answer: Unsaved };
  /** Reads per-environment Agent harness and saved-command preferences. */
  agentPreferences: { with: Record<never, never>; answer: AgentPreferencesAnswer };
  /** Updates per-environment Agent harness and saved-command preferences atomically. */
  updateAgentPreferences: { with: AgentPreferencesMutationData; answer: AgentPreferencesUpdateAnswer };
}

export type FromView =
  /** The view can receive now. The answer is `show`. */
  | { type: 'ready' }
  /** For the engine: the client's messages from docs/docker-api.md. */
  | { type: 'engine'; message: Message }
  /** Something small to give back with `show` when the view opens again. */
  | { type: 'remember'; state: unknown }
  /** For the tab. */
  | { type: 'title'; title: string }
  | ({ type: 'do' } & Action)
  /** The answer has the same `id`. */
  | { [Name in keyof Questions]: { type: 'ask'; id: number; question: Name; with: Questions[Name]['with'] } }[keyof Questions];

export type ToView =
  /**
   * Can come again, when somebody opens a view that is already there with other parameters. `home` is the
   * origin of the page, if it shows published ports through service workers: see preview/view.ts. Without
   * it, they are at their own address, such as http://localhost:8080. It is null if only cauldron-bridge can
   * open them for the browser, as in the Chrome extension. `bridgeCommand` starts cauldron-bridge for this page.
   * Only the view `bridge` gets it, after somebody has turned the bridge on. `environment` is the project, or the
   * other container, that the window works in. Nothing if it is about all containers.
   * The home editor offers its own terminal in Containers. Only Run can start a command in a fresh terminal.
   */
  | ({ type: 'show'; state?: unknown; home?: string | null; bridgeCommand?: string; environment?: string; canOpenTerminal?: boolean; canStartInTerminal?: boolean } & Shown)
  /** From the engine: the server's messages. */
  | { type: 'engine'; message: Message }
  /** Without an answer, the editor could not find out. */
  | { type: 'answer'; id: number; answer?: unknown };

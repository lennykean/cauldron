// What the page offers to the panel for coding agents: see agents.ts. Like terminal-programs.ts, these are only
// types, and nothing from VS Code.

/** A program that somebody can choose. */
export interface AgentKind {
	id: string;
	/** What people call it: Claude Code. */
	name: string;
	/** One of VS Code's own. */
	icon: string;
	/** Ask the person each time. The command line is never a saved preference. */
	askForCommand?: boolean;
}

/** An agent that runs, or that has just ended. */
export interface AgentSession {
	/** `TerminalPrograms.attach` knows its terminal by this number. */
	id: number;
	/** The name that the program sends to Cauldron's MCP server. */
	session?: string;
	/** What people call the program. */
	agent: string;
	/** Name for the session, including its number when several sessions have the same name. */
	label?: string;
	/** Display name of the project or standalone container. */
	project: string;
	/** Standalone containers open by ID, even if the name has changed. */
	standaloneContainer?: string;
	/** Whether this is the project of the window. */
	isHere: boolean;
	/** A program can report an error and keep running. Only a terminal exit means ended. */
	state: 'new' | 'working' | 'asks' | 'done' | 'error' | 'ended';
	/** Only after the program has exited. Zero is success, even though the session has ended. */
	exitCode?: number;
	/** A live program that may have unsaved work even when it reports no activity. */
	needsEndConfirmation?: boolean;
	/** What its work is about, if it says so. */
	title: string;
	/** What it does right now, what it asks, or why it has ended. */
	text: string;
	/** When the work or the question began, in milliseconds since 1970. */
	since?: number;
	/** How long the work took that is done, in milliseconds. */
	took?: number;
	/** Changes in the project since the session's last prompt, if any. */
	changes?: AgentChanges;
}

/** Summary of changes in the project since an agent's prompt. */
export interface AgentChanges {
	files: number;
	added: number;
	removed: number;
	/** When the snapshot was taken, in milliseconds since 1970. */
	since: number;
	/** True when more than one session is active in the same project. */
	sharedProject?: boolean;
}

/** The box at the line that the person has gone to. All its numbers start at 1. */
export interface AgentMark {
	answer: number;
	session: string;
	agent: string;
	number: number;
	text: string;
	at: number;
	count: number;
	line: number;
	path: string;
	file: string;
}

/** Docker access for all programs in a project. */
export type AgentDocker = 'always' | 'asks' | 'never';

/** Says `change` when something about the sessions is different. */
export interface AgentPrograms extends EventTarget {
	readonly kinds: readonly AgentKind[];
	/** The oldest one first, of all projects. */
	readonly sessions: readonly AgentSession[];
	/**
	 * Starts one in the project of the window, and returns its number. It can have to be downloaded first:
	 * `onProgress` gets the words for that.
	 */
	start(kind: string, size: { columns: number; rows: number } | undefined, onProgress: (text: string) => void, command?: string): Promise<number>;
	/** An input error, if any, before the terminal opens. */
	commandError(text: string): string | undefined;
	/**
	 * Somebody has started an agent in this project for the first time, and can choose whether it uses Docker. Until
	 * then, it can. Goes away when they choose, and when they go on working.
	 */
	readonly offer: { agent: string; project: string } | undefined;
	chooseDocker(state: AgentDocker): Promise<void>;
	/** Ends the program, and forgets it. */
	end(id: number): Promise<void>;
	/** Opens the project or standalone container of a session. */
	open(id: number, options?: { apart: boolean }): void;
	/** Opens a review of the changes since the session's prompt. */
	review?(id: number): Promise<void>;
}

// What the page offers to the terminals of VS Code: see terminals.ts. These are only types, and nothing from VS Code,
// so the page uses this file, too.

export type Variables = Readonly<Record<string, string>>;

/** An entry of the list next to the plus sign. */
export interface TerminalProfile {
	id: string;
	title: string;
	/** One of VS Code's own. */
	icon?: string;
	/** Whether the settings count there, which a folder can also have: variables, for example. */
	takesSettings?: boolean;
}

export interface TerminalOrder {
	/** Where it runs. Without one, that is the first profile. */
	profile?: string;
	/** Without one, it is a shell. */
	command?: string;
	args: string[];
	/** Empty if nobody has chosen one. */
	folder: string;
	/** What VS Code, its settings and the extensions add to the variables that programs have there anyway. */
	variables(given: Variables): Promise<Record<string, string>>;
	/** The addresses of the folders that are open in the window. */
	folders: string[];
	columns: number;
	rows: number;
	/** It is from a `tasks.json` or an extension, and not a shell for a person. */
	isTask: boolean;
	/** The program goes on without the page. The next page finds it with `left`. */
	keep: boolean;
	/** Only the initial launch can consume the reservation. A manual relaunch runs the configured command. */
	takeRequest?<T>(take: (id: string) => T | undefined): T | undefined;
	/** A program that ends the terminal can offer a retry. Without a receipt, keep the ordinary exit message. */
	reportExit?(code: number, message: string, action: string): Promise<boolean> | undefined;
}

export interface TerminalWrite {
	/** Generated input can go stale while an earlier key or a snapshot is pending. */
	canWrite?(): boolean;
	written(accepted: boolean): void;
}

export interface TerminalProgram {
	/** Unique among all windows. 0 if no other page can find the program. */
	readonly id: number;
	/** Its programs have this in their variables, so that somebody can say in which terminal they are. */
	readonly mark: string | undefined;
	/** For the tab, as long as nobody knows a better one. */
	readonly title: string;
	/** Resolves when the program runs. If it cannot start, the error says why. */
	readonly started: Promise<{ pid: number; folder: string; title: string }>;
	/** A real rebuild can give an existing terminal a new process. The editor must serialize its current PID. */
	onRestart?(process: { pid: number; folder: string }): void;
	/** It is only read as fast as the terminal can show it. */
	readonly output: ReadableStream<string>;
	/** With the exit code, after the end of the output. An error with a `code` says why nobody could use the program. */
	readonly ended: Promise<number | undefined>;
	/** Reports success only after the attached program's input stream accepts the bytes. */
	write(data: string | Uint8Array, receipt?: TerminalWrite): void;
	resize(columns: number, rows: number): void;
	signal(name: string): void;
	/** Somebody has closed the terminal. */
	close(): void;
	/** The page goes away. */
	leave(): void;
}

/** A program that still runs, although the page of its terminal is gone. */
export interface LeftProgram {
	id: number;
	pid: number;
	title: string;
	/** What somebody has called its terminal. */
	name?: string;
	icon?: string;
	folder: string;
}

/** What the page has to offer. Says `change` when the profiles are other ones. */
export interface TerminalPrograms extends EventTarget {
	/** New terminals use the first one. */
	readonly profiles: readonly TerminalProfile[];
	/** The variables that programs have anyway, as soon as somebody knows them. */
	readonly variables: Variables | undefined;
	start(order: TerminalOrder): TerminalProgram;
	/** The first picture uses the receiving terminal's grid, including when the panel is hidden. */
	attach(id: number, size?: { width: number; height: number }): TerminalProgram | undefined;
	/** What the last page of this window has left behind, with its last `arrange`. */
	left(): Promise<{ arrangement: unknown; programs: LeftProgram[]; failed?: boolean } | undefined>;
	/** How the terminals are arranged now, in VS Code's own words. */
	arrange(arrangement: unknown): void;
	/** Somebody has given a terminal a name or another icon. */
	change(id: number, change: { name?: string; icon?: string }): void;
}

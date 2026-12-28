// What the page has for terminals. It is known before VS Code starts.

import type { TerminalOrder, TerminalProgram, TerminalPrograms } from './terminal-programs.js';

let programs: TerminalPrograms | undefined;

/** Has to be called before VS Code starts. */
export function setTerminals(value: TerminalPrograms): void {
	programs = value;
}

export const programsOfPage = (): TerminalPrograms | undefined => programs;

export function takeRequest<T>(chosen: Record<string, string | null | undefined> | undefined, env: Record<string, string | undefined>, take: (id: string) => T | undefined): T | undefined {
	if (!chosen?.CAULDRON_RUN_REQUEST) return undefined;
	const request = take(chosen.CAULDRON_RUN_REQUEST);
	if (request !== undefined) {
		delete chosen.CAULDRON_RUN_REQUEST;
		delete env.CAULDRON_RUN_REQUEST;
	}
	return request;
}

const reports = new WeakMap<object, { code?: number }>();

/** VS Code can reuse a launch configuration for another process. A late answer still belongs to the old one. */
export function exitReporter(launch: object, show: (message: string, action: string) => Promise<boolean> | undefined): NonNullable<TerminalOrder['reportExit']> {
	const receipt: { code?: number } = {};
	reports.set(launch, receipt);
	return (code, message, action) => {
		if (reports.get(launch) !== receipt) return undefined;
		const choice = show(message, action);
		if (choice) receipt.code = code;
		return choice;
	};
}

export const exitReported = (launch: object, code: unknown): boolean => typeof code === 'number' && reports.get(launch)?.code === code;

// VS Code supplies a launch configuration only for new programs. Restored ones have a persistent number.
const attached = new Map<number, string>();
export const restoredMark = (id: number | undefined): string | undefined => id === undefined ? undefined : attached.get(id);

/** Editor inputs and the panel restore independently. Only the panel must wait for the editor inputs to be known. */
export function terminalRecovery(page: TerminalPrograms, editorIds: () => Promise<number[]>, warn: () => void, grid?: (id: number) => { cols: number; rows: number } | undefined) {
	let inventory: ReturnType<TerminalPrograms['left']> | undefined;
	const left = () => inventory ??= page.left().then(result => {
		if (result?.failed) warn();
		return result;
	}, () => {
		warn();
		return undefined;
	});

	// An undefined process would tell VS Code to start a new shell. Report a launch error instead.
	const attach = (id: number): TerminalProgram => {
		// A line can wrap differently here. The picture positions the cursor by row and column.
		const screen = grid?.(id);
		const program = page.attach(id, screen?.cols && screen.rows ? { width: screen.cols, height: screen.rows } : undefined);
		if (!program) throw new Error('Terminal unavailable.');
		if (program.mark) {
			attached.set(id, program.mark);
			const drop = () => attached.delete(id);
			void program.ended.then(drop, drop);
		}
		return program;
	};
	return {
		attach,
		async editor(id: number, pid: number): Promise<() => TerminalProgram> {
			const program = (await left())?.programs.find(item => item.id === id);
			return () => {
				if (program?.pid && pid && program.pid !== pid) throw new Error('Terminal unavailable.');
				return attach(id);
			};
		},
		async panel() {
			const result = await left();
			if (!result?.programs.length) return result;
			const reserved = new Set(await editorIds());
			return { ...result, programs: result.programs.filter(program => !reserved.has(program.id)) };
		},
	};
}

// Shared port classification for desktop views and open-port notices.

/** Debugger ports opened by language runtimes rather than user services (Node inspect, Chrome CDP, debugpy, delve, JDWP, Xdebug, VS Code debug). */
export const DEBUGGER_PORTS: ReadonlySet<number> = new Set([2345, 4711, 5005, 5678, 5858, 9003, 9222, 9229, 9230]);

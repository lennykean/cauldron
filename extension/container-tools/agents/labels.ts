// The labels of a terminal with an agent. The page sets them, and the extension reads them.

/** Which agent is in it: `claude`, and `Claude Code` for people. */
export { AGENT, AGENT_NAME } from '../../shared/src/inside.ts';
/** A name that the agent also knows, and gives to the MCP server, so that its marks are known as its own. */
export const SESSION = 'cauldron.session';
/** Set when this session reports prompt submissions via its own hook (so Enter is not intercepted). */
export const PROMPT_HOOK = 'cauldron.prompt-hook';

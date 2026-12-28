// The types of sessions with Python, as in launch.json.

/** What our sessions have. Two extensions with one type would compete for each session. */
export const OWN = 'cauldron-python';
/** The names of VS Code's extension for Python. They become ours, unless somebody has installed a debugger for them. */
export const FROM_FILES = ['debugpy', 'python'];

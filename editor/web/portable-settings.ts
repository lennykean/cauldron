// Cleanup requests apply only to the local immutable editor slots.
export const EDITOR_CLEANUP_PREFIX = 'cauldron-editor-cleanup:';

export function portableSettings(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(settings).filter(([name]) => !name.startsWith(EDITOR_CLEANUP_PREFIX)));
}

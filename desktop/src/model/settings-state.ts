// Pure load-phase and focus-preservation rules for the dedicated Cauldron Settings editor tab.

import type { AgentPreferencesAnswer } from '../protocol.ts';

export const READ_ERROR_MESSAGE = 'Agent preferences unreadable.';

export type SettingsLoadPhase = 'loading' | 'ready' | 'error';

export interface ResolvedSettingsLoad {
  phase: SettingsLoadPhase;
  error?: string;
  snapshot?: AgentPreferencesAnswer;
}

/**
 * Keeps actual read failures (including an undefined bridge answer) distinct from loading
 * and from stored defaults.
 */
export function resolveAgentPreferencesLoad(
  answer: AgentPreferencesAnswer | undefined,
  hadReadySnapshot: boolean,
): ResolvedSettingsLoad {
  if (!answer) {
    return {
      phase: hadReadySnapshot ? 'ready' : 'error',
      error: READ_ERROR_MESSAGE,
    };
  }
  if (answer.error) {
    return {
      phase: hadReadySnapshot ? 'ready' : 'error',
      error: answer.error,
      snapshot: answer,
    };
  }
  return {
    phase: 'ready',
    snapshot: answer,
  };
}

/**
 * Initial focus moves to the first setting control at most once on first ready load,
 * only when the document is active and no other element (inside or outside the view) owns focus,
 * and never after user interaction, a panel/tab switch, or a refresh.
 */
export function shouldFocusInitialSettingsControl(input: {
  phase: SettingsLoadPhase;
  isInitialLoad: boolean;
  didAttemptInitialFocus: boolean;
  userInteracted: boolean;
  documentHasFocus: boolean;
  hasNeutralDocumentFocus: boolean;
}): boolean {
  return (
    input.phase === 'ready' &&
    input.isInitialLoad &&
    !input.didAttemptInitialFocus &&
    !input.userInteracted &&
    input.documentHasFocus &&
    input.hasNeutralDocumentFocus
  );
}

/**
 * Restores focus to the saved/edited command row only if focus belonged to the closing form
 * (or fell back to document.body when the form unmounted), preserving the user's next key target
 * if they deliberately moved focus elsewhere while saving.
 */
export function shouldRestoreFocusAfterFormClose(input: {
  focusWasInForm: boolean;
  activeElementIsBody: boolean;
}): boolean {
  return input.focusWasInForm || input.activeElementIsBody;
}

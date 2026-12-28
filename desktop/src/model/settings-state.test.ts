import assert from 'node:assert/strict';
import test from 'node:test';
import {
  READ_ERROR_MESSAGE,
  resolveAgentPreferencesLoad,
  shouldFocusInitialSettingsControl,
  shouldRestoreFocusAfterFormClose,
} from './settings-state.ts';

test('undefined bridge answer produces error phase with visible message, distinct from loading and stored defaults', () => {
  const initialFailure = resolveAgentPreferencesLoad(undefined, false);
  assert.deepEqual(initialFailure, { phase: 'error', error: READ_ERROR_MESSAGE });

  const storedReadError = resolveAgentPreferencesLoad(
    { version: 0, preferences: { harnesses: {}, commands: [] }, adapters: [], error: READ_ERROR_MESSAGE },
    false,
  );
  assert.equal(storedReadError.phase, 'error');
  assert.equal(storedReadError.error, READ_ERROR_MESSAGE);

  const validDefaults = resolveAgentPreferencesLoad(
    { version: 0, seq: 1, preferences: { harnesses: {}, commands: [] }, adapters: [] },
    false,
  );
  assert.equal(validDefaults.phase, 'ready');
  assert.equal(validDefaults.error, undefined);

  // If a later refresh returns undefined after a valid snapshot was already loaded, keep ready snapshot + show alert.
  const laterRefreshFailure = resolveAgentPreferencesLoad(undefined, true);
  assert.equal(laterRefreshFailure.phase, 'ready');
  assert.equal(laterRefreshFailure.error, READ_ERROR_MESSAGE);
});

test('initial settings focus runs once when document is active with no active field, and never on inactive document, external focus, prior interaction, or panel switch', () => {
  // 1. No active field (neutral focus) & document active on initial ready load -> focus first control once.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'ready',
      isInitialLoad: true,
      didAttemptInitialFocus: false,
      userInteracted: false,
      documentHasFocus: true,
      hasNeutralDocumentFocus: true,
    }),
    true,
  );

  // 2. Document inactive -> do NOT focus.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'ready',
      isInitialLoad: true,
      didAttemptInitialFocus: false,
      userInteracted: false,
      documentHasFocus: false,
      hasNeutralDocumentFocus: true,
    }),
    false,
  );

  // 3. External/sibling field owns focus (even without descendant interaction) -> do NOT steal focus.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'ready',
      isInitialLoad: true,
      didAttemptInitialFocus: false,
      userInteracted: false,
      documentHasFocus: true,
      hasNeutralDocumentFocus: false,
    }),
    false,
  );

  // 4. User interaction before first read resolution -> do NOT steal focus.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'ready',
      isInitialLoad: true,
      didAttemptInitialFocus: false,
      userInteracted: true,
      documentHasFocus: true,
      hasNeutralDocumentFocus: true,
    }),
    false,
  );

  // 5. Panel/tab switch or later refresh (isInitialLoad: false) -> do NOT reclaim focus.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'ready',
      isInitialLoad: false,
      didAttemptInitialFocus: false,
      userInteracted: false,
      documentHasFocus: true,
      hasNeutralDocumentFocus: true,
    }),
    false,
  );

  // 6. Once-only behavior (didAttemptInitialFocus: true) -> do NOT focus again.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'ready',
      isInitialLoad: true,
      didAttemptInitialFocus: true,
      userInteracted: false,
      documentHasFocus: true,
      hasNeutralDocumentFocus: true,
    }),
    false,
  );

  // Loading or error phases -> do NOT focus.
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'loading',
      isInitialLoad: true,
      didAttemptInitialFocus: false,
      userInteracted: false,
      documentHasFocus: true,
      hasNeutralDocumentFocus: true,
    }),
    false,
  );
  assert.equal(
    shouldFocusInitialSettingsControl({
      phase: 'error',
      isInitialLoad: true,
      didAttemptInitialFocus: false,
      userInteracted: false,
      documentHasFocus: true,
      hasNeutralDocumentFocus: true,
    }),
    false,
  );
});

test('form close restores focus only when focus was inside the form or fell to body, preserving next key target elsewhere', () => {
  assert.equal(shouldRestoreFocusAfterFormClose({ focusWasInForm: true, activeElementIsBody: false }), true);
  assert.equal(shouldRestoreFocusAfterFormClose({ focusWasInForm: false, activeElementIsBody: true }), true);
  assert.equal(shouldRestoreFocusAfterFormClose({ focusWasInForm: false, activeElementIsBody: false }), false);
});

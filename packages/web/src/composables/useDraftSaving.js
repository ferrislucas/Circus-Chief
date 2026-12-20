import { ref, onUnmounted } from 'vue';
import { api } from './useApi.js';

/**
 * Composable for managing draft/pending prompt saving with debounced server persistence.
 *
 * Handles:
 * - Immediate reactive state sync (for button enabling)
 * - Debounced server save (500ms) to avoid excessive API calls
 * - Save status tracking (saved, saving, unsaved, error)
 *
 * @param {Object} options
 * @param {import('vue').Ref<string>} options.input - Reactive input value
 * @param {import('vue').Ref<boolean>} options.canSendMessage - Whether the session can accept messages
 * @param {import('vue').Ref<boolean>} [options.isRunning] - Whether the session is currently running
 * @param {() => string} options.getSessionId - Function that returns the current session ID
 * @returns {Object} Draft saving utilities
 */
/**
 * Decide whether a mount-time server draft may populate the textarea.
 *
 * Mount-time hydration is async: under a slow server it can resolve AFTER
 * the user has already typed (e.g. switching to a freshly created child
 * session in the overlay and typing immediately). Whatever is already in
 * the input is newer than the server value, so restoring then would wipe
 * the user's text and Send would submit an empty prompt (silently dropped
 * by the empty-prompt guard, leaving the session idle with no messages).
 * Fresh mounts start with an empty input, so only restore into an empty
 * field. Whitespace-only input counts as empty: it is not submittable and
 * carries no user content worth preserving.
 *
 * @param {string} currentInput - The current textarea value
 * @returns {boolean} True when the server draft may be restored
 */
export function shouldRestoreServerDraft(currentInput) {
  return !currentInput || currentInput.trim().length === 0;
}

export function useDraftSaving({ input: inputRef, canSendMessage, isRunning, getSessionId }) {
  const input = inputRef;
  const saveStatus = ref('saved'); // 'saved', 'saving', 'error', 'unsaved'
  const saveError = ref('');
  let inputSyncTimer = null;
  let draftSaveTimer = null;
  let inflightSave = null;

  /**
   * Handle textarea input with debounced sync to reactive state and server.
   * Syncs to reactive state immediately (for button enabling) but debounces server save.
   * @param {Event} event - The input event
   */
  function handleInput(event) {
    const value = event.target.value;

    // Sync to reactive state IMMEDIATELY (for button enabling to work)
    input.value = value;

    // Mark as unsaved immediately (but only if status changed)
    if (saveStatus.value !== 'unsaved' && saveStatus.value !== 'saving') {
      saveStatus.value = 'unsaved';
    }

    // Debounce the server save
    if (inputSyncTimer) clearTimeout(inputSyncTimer);
    if (draftSaveTimer) clearTimeout(draftSaveTimer);

    inputSyncTimer = setTimeout(() => {
      // Bail if input has been superseded (e.g. cleared on Send) between
      // the debounce scheduling and the timer firing. This prevents the
      // "ghost prompt" bug where a stale value gets written back to the
      // server after the user has already sent the message.
      if (input.value !== value) return;
      // Auto-save to server (for all waiting/stopped/error sessions, or running state)
      if (canSendMessage.value || isRunning?.value) {
        // Read the current input.value rather than the captured closure value
        // to guarantee the freshest text is persisted.
        savePendingPrompt(input.value);
      }
    }, 500); // Debounce 500ms for server save
  }

  /**
   * Save the pending prompt to the server.
   * @param {string} prompt - The prompt text to save
   */
  async function savePendingPrompt(prompt) {
    const request = (async () => {
      try {
        saveStatus.value = 'saving';
        saveError.value = '';
        await api.updateSessionPendingPrompt(getSessionId(), prompt);
        saveStatus.value = 'saved';
        // Reset save status after 2 seconds
        if (draftSaveTimer) clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(() => {
          if (saveStatus.value === 'saved') {
            saveStatus.value = 'saved';
          }
        }, 2000);
      } catch (err) {
        saveStatus.value = 'error';
        saveError.value = err.message;
        console.error('Failed to save pending prompt:', err);
      }
    })();
    inflightSave = request;
    try {
      await request;
    } finally {
      if (inflightSave === request) inflightSave = null;
    }
  }

  /**
   * Immediately flush any pending (debounced) draft save.
   * Clears timers and saves the current input value if there's unsaved text.
   * Call this before the component is destroyed or the session switches.
   */
  function flush() {
    // Clear pending debounce timers so they don't fire after flush
    if (inputSyncTimer) {
      clearTimeout(inputSyncTimer);
      inputSyncTimer = null;
    }
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }

    // If there's unsaved content, save it immediately
    if (saveStatus.value === 'unsaved' || saveStatus.value === 'saving') {
      const currentValue = input.value;
      if (currentValue != null) {
        savePendingPrompt(currentValue);
      }
    }
  }

  /**
   * Cancel any pending debounced draft save WITHOUT hitting the server.
   *
   * Call this from Send/Start flows so a debounce scheduled just before the
   * user clicked Send cannot fire and re-write the old prompt back to the
   * server's `pendingPrompt` after we've already cleared it.
   *
   * Unlike `flush()`, this never calls the API — it just discards the
   * pending work and marks the draft as saved (there's nothing to save).
   */
  function cancel() {
    if (inputSyncTimer) {
      clearTimeout(inputSyncTimer);
      inputSyncTimer = null;
    }
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    saveStatus.value = 'saved';
  }

  /**
   * Durably discard the session's saved draft (FR-6/AC-3): clear pending
   * debounce timers, wait for any in-flight save to finish, then persist a
   * null `pendingPrompt` so the server no longer holds the discarded text.
   *
   * The ordering is the whole point: the only writer that could resurrect
   * the draft after our clear is the PATCH carrying the old text, so that
   * request must be finished before the null write goes out — the server's
   * last write is always `null`.
   *
   * Resolves even when the clear request fails (recorded in `saveStatus` /
   * `saveError`): callers run this after an operation (e.g. a fork) that has
   * already succeeded, so there is nothing to propagate.
   */
  async function clear() {
    if (inputSyncTimer) {
      clearTimeout(inputSyncTimer);
      inputSyncTimer = null;
    }
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    try {
      if (inflightSave) await inflightSave;
    } catch { /* a failed in-flight save must not block the clear */ }
    try {
      await api.updateSessionPendingPrompt(getSessionId(), null);
      saveStatus.value = 'saved';
    } catch (err) {
      saveStatus.value = 'error';
      saveError.value = err.message;
    }
  }

  /**
   * Clean up timers. Should be called on component unmount.
   */
  function cleanup() {
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    if (inputSyncTimer) clearTimeout(inputSyncTimer);
  }

  onUnmounted(cleanup);

  return {
    saveStatus,
    saveError,
    handleInput,
    savePendingPrompt,
    flush,
    cancel,
    clear,
    cleanup,
  };
}

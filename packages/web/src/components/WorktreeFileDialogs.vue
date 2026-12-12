<template>
  <div
    v-if="dialog"
    class="wt-dialog-scrim"
    @click.self="$emit('cancel')"
  >
    <div
      class="wt-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wt-dialog-title"
    >
      <h2 id="wt-dialog-title">
        {{ dialog === 'delete' ? 'Delete file' : 'Rename file' }}
      </h2>
      <p v-if="dialog === 'delete'">
        Delete <code>{{ path }}</code> from the worktree? This does not create a commit.
      </p>
      <template v-else>
        <p v-if="section !== 'untracked'">
          Tracked files are staged so git keeps this as a rename.
        </p>
        <label class="wt-path-label">
          New path
          <input
            class="wt-path-input"
            :value="draft"
            aria-label="New path"
            @input="$emit('update:draft', $event.target.value)"
          >
        </label>
      </template>
      <p class="wt-dialog-note">
        If an agent is running, it may be using this file.
      </p>
      <div class="wt-dialog-actions">
        <button
          type="button"
          @click="$emit('cancel')"
        >
          Cancel
        </button>
        <button
          type="button"
          :disabled="busy"
          @click="$emit('confirm')"
        >
          {{ dialog === 'delete' ? 'Delete' : 'Rename' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
defineProps({
  dialog: { type: String, default: null },
  path: { type: String, default: '' },
  section: { type: String, default: '' },
  draft: { type: String, default: '' },
  busy: { type: Boolean, default: false },
});

defineEmits(['cancel', 'confirm', 'update:draft']);
</script>

<style scoped>
.wt-dialog-scrim {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  padding: 1rem;
}

.wt-dialog {
  width: min(28rem, 100%);
  padding: 1rem;
  border-radius: 8px;
  background: var(--color-background-mute, var(--color-background));
  color: var(--color-text);
}

.wt-path-label {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.wt-path-input,
.wt-dialog-actions button {
  min-height: 2.75rem;
}

.wt-path-input {
  width: 100%;
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: transparent;
  color: inherit;
}

.wt-dialog-note {
  color: var(--color-text-soft);
  font-size: 0.8125rem;
}

.wt-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.wt-dialog-actions button {
  padding: 0.4rem 0.8rem;
  cursor: pointer;
}

@media (min-width: 768px) {
  .wt-dialog-scrim {
    align-items: center;
  }
}
</style>

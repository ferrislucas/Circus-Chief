<template>
  <div class="file-actions">
    <button
      type="button"
      class="file-actions-button"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="`Actions for ${path}`"
      @click.stop="open = !open"
    >
      ⋯
    </button>
    <div
      v-if="open"
      class="file-actions-menu"
      role="menu"
    >
      <button
        type="button"
        role="menuitem"
        :disabled="disabled"
        @click.stop="choose('rename')"
      >
        Rename
      </button>
      <button
        type="button"
        role="menuitem"
        :disabled="disabled"
        @click.stop="choose('delete')"
      >
        Delete
      </button>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';

defineProps({
  path: { type: String, required: true },
  disabled: { type: Boolean, default: false },
});

const emit = defineEmits(['rename', 'delete']);
const open = ref(false);

function choose(action) {
  open.value = false;
  emit(action);
}
</script>

<style scoped>
.file-actions {
  position: relative;
  flex-shrink: 0;
}

.file-actions-button,
.file-actions-menu button {
  min-width: 2.75rem;
  min-height: 2.75rem;
}

.file-actions-button {
  border: none;
  background: transparent;
  color: var(--color-text-soft);
  cursor: pointer;
  border-radius: 4px;
  font-size: 1.25rem;
  line-height: 1;
}

.file-actions-menu {
  position: absolute;
  z-index: 5;
  right: 0;
  top: 100%;
  min-width: 8rem;
  padding: 0.25rem;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-background-mute, var(--color-background));
}

.file-actions-menu button {
  display: block;
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--color-text);
  cursor: pointer;
  padding: 0.5rem 0.75rem;
}

.file-actions-menu button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>

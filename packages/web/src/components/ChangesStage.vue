<template>
  <div
    class="changes-stage"
    :class="stageClass"
  >
    <div
      v-if="open && layout === 'drawer'"
      class="tree-scrim"
      @click="$emit('close')"
    />
    <DiffFileTree
      v-if="open"
      :entries="entries"
      :layout="layout"
      :selected-key="selectedKey"
      @close="$emit('close')"
      @select="$emit('select', $event)"
      @rename="$emit('rename', $event)"
      @delete="$emit('delete', $event)"
    />
    <div class="changes-stage-main">
      <slot />
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import DiffFileTree from './DiffFileTree.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  layout: { type: String, default: 'dock' },
  entries: { type: Array, required: true },
  selectedKey: { type: String, default: '' },
});

defineEmits(['close', 'select', 'rename', 'delete']);

const stageClass = computed(() => {
  if (!props.open) return null;
  return props.layout === 'drawer' ? 'is-drawer' : 'is-docked';
});
</script>

<style scoped>
.changes-stage.is-docked {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
}

.changes-stage.is-docked :deep(.diff-file-tree) {
  width: 18rem;
  flex: 0 0 18rem;
  position: sticky;
  top: calc(var(--header-height-computed, 51px) + var(--viewport-offset-top, 0px));
  max-height: calc(100vh - var(--header-height-computed, 51px) - 2rem);
  overflow: auto;
}

.changes-stage-main {
  flex: 1;
  min-width: 0;
  max-width: 100%;
}

.changes-stage.is-drawer :deep(.diff-file-tree) {
  position: fixed;
  z-index: 110;
  top: calc(var(--header-height-computed, 51px) + var(--viewport-offset-top, 0px));
  bottom: 0;
  left: 0;
  overflow: hidden;
  background: var(--color-background);
}

.tree-scrim {
  position: fixed;
  inset: 0;
  z-index: 105;
  background: rgba(0, 0, 0, 0.45);
}
</style>

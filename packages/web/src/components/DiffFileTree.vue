<template>
  <aside
    class="diff-file-tree"
    :class="`layout-${layout}`"
    aria-label="Changed files"
  >
    <div class="tree-header">
      <span>Changed files</span>
      <button
        type="button"
        class="tree-close"
        @click="$emit('close')"
      >
        Close
      </button>
    </div>
    <input
      v-model="filter"
      class="tree-filter"
      type="search"
      placeholder="Filter files"
      aria-label="Filter changed files"
    >
    <div
      class="tree-body"
      role="tree"
    >
      <p
        v-if="visibleNodes.length === 0"
        class="tree-empty"
      >
        No matching files
      </p>
      <DiffFileTreeNode
        v-for="node in visibleNodes"
        :key="node.entry?.key || `dir:${node.path}`"
        :node="node"
        :collapsed="collapsed"
        :selected-key="selectedKey"
        @toggle="toggleDir"
        @select="$emit('select', $event)"
        @rename="$emit('rename', $event)"
        @delete="$emit('delete', $event)"
      />
    </div>
  </aside>
</template>

<script setup>
import { computed, ref } from 'vue';
import DiffFileTreeNode from './DiffFileTreeNode.vue';
import { buildDiffFileTree } from '../utils/diffFileTree.js';

const props = defineProps({
  entries: { type: Array, required: true },
  layout: { type: String, default: 'dock' },
  selectedKey: { type: String, default: '' },
});

defineEmits(['close', 'select', 'rename', 'delete']);

const filter = ref('');
const collapsed = ref({});

const visibleNodes = computed(() => buildDiffFileTree(props.entries, filter.value));

function toggleDir(path) {
  collapsed.value = { ...collapsed.value, [path]: !collapsed.value[path] };
}
</script>

<style scoped>
.diff-file-tree {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  box-sizing: border-box;
  min-width: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--border-radius, 6px);
  background: var(--color-background);
  padding: 0.5rem;
}

.tree-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  min-height: 2rem;
  font-size: 0.8125rem;
  font-weight: 600;
}

.tree-close {
  min-height: 2.25rem;
  padding: 0 0.15rem;
  border: none;
  background: transparent;
  color: var(--color-primary);
  cursor: pointer;
}

.tree-filter {
  box-sizing: border-box;
  width: 100%;
  min-height: 2.5rem;
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-background-soft, transparent);
  color: var(--color-text);
}

.tree-body {
  overflow: auto;
}

.tree-empty {
  color: var(--color-text-soft);
  font-size: 0.8125rem;
}

.layout-drawer {
  width: min(20rem, calc(100vw - 2.75rem));
  height: 100%;
  overflow: hidden;
  border-radius: 0 8px 8px 0;
  border-top: none;
  border-bottom: none;
  border-left: none;
  box-shadow: 8px 0 24px rgba(0, 0, 0, 0.4);
  padding: 0.75rem 0.65rem 1rem;
}

.layout-drawer .tree-body {
  flex: 1;
  min-height: 0;
}
</style>

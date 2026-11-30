<template>
  <div
    v-if="node.type === 'dir'"
    class="tree-dir"
    role="treeitem"
    :aria-expanded="open"
  >
    <button
      type="button"
      class="tree-row"
      @click="$emit('toggle', node.path)"
    >
      <span
        class="tree-chevron"
        aria-hidden="true"
      >{{ open ? '▼' : '▶' }}</span>
      <span class="tree-label">{{ node.name }}</span>
    </button>
    <div
      v-if="open"
      class="tree-children"
      role="group"
    >
      <DiffFileTreeNode
        v-for="child in node.children"
        :key="childKey(child)"
        :node="child"
        :collapsed="collapsed"
        :selected-key="selectedKey"
        @toggle="$emit('toggle', $event)"
        @select="$emit('select', $event)"
        @rename="$emit('rename', $event)"
        @delete="$emit('delete', $event)"
      />
    </div>
  </div>
  <div
    v-else
    class="tree-file"
    :class="{ 'is-selected': selected }"
    role="treeitem"
    :aria-selected="selected"
  >
    <button
      type="button"
      class="tree-row"
      @click="$emit('select', node.entry)"
    >
      <span :class="['file-badge', `file-badge-${letter.toLowerCase()}`]">{{ letter }}</span>
      <span class="tree-file-name">
        <span class="tree-name">{{ node.name }}</span>
        <span
          v-if="showOldPath"
          class="tree-rename-from"
        >{{ node.entry.oldPath }}</span>
      </span>
      <span class="section-chip">{{ node.entry.section }}</span>
    </button>
    <FileActionsMenu
      :path="node.entry.path"
      :disabled="node.entry.isDeleted"
      @rename="$emit('rename', node.entry)"
      @delete="$emit('delete', node.entry)"
    />
  </div>
</template>

<script setup>
import { computed } from 'vue';
import FileActionsMenu from './FileActionsMenu.vue';
import DiffFileTreeNode from './DiffFileTreeNode.vue';
import { statusLetter } from '../utils/diffFileTree.js';

const props = defineProps({
  node: { type: Object, required: true },
  collapsed: { type: Object, required: true },
  selectedKey: { type: String, default: '' },
});

defineEmits(['toggle', 'select', 'rename', 'delete']);

const open = computed(() => props.node.type === 'dir' && !props.collapsed[props.node.path]);
const letter = computed(() => (props.node.entry ? statusLetter(props.node.entry) : 'M'));
const selected = computed(() => props.node.entry?.key === props.selectedKey);
const showOldPath = computed(() => props.node.entry?.isRenamed && props.node.entry.oldPath && props.node.entry.oldPath !== props.node.entry.path);

function childKey(child) {
  return child.entry?.key || `dir:${child.path}`;
}
</script>

<style scoped>
.tree-dir {
  display: block;
}

.tree-children {
  margin-left: 0.7rem;
  padding-left: 0.35rem;
  border-left: 1px solid var(--color-border);
}

.tree-file {
  display: flex;
  align-items: stretch;
}

.tree-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 1;
  min-width: 0;
  min-height: 2.75rem;
  padding: 0.2rem 0.35rem;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--color-text);
  cursor: pointer;
  text-align: left;
}

.tree-row:hover,
.tree-file.is-selected .tree-row {
  background: var(--color-background-mute, rgba(255, 255, 255, 0.06));
}

.tree-chevron,
.file-badge {
  flex: 0 0 1.25rem;
  width: 1.25rem;
  height: 1.25rem;
}

.tree-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-soft);
  font-size: 0.6875rem;
}

.tree-label,
.tree-file-name {
  min-width: 0;
  flex: 1;
}

.tree-label,
.tree-name,
.tree-rename-from {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tree-label,
.tree-name {
  font-size: 0.8125rem;
  line-height: 1.2;
}

.tree-rename-from,
.section-chip {
  color: var(--color-text-soft);
  font-size: 0.6875rem;
  line-height: 1.2;
}

.section-chip {
  flex: 0 0 auto;
  font-size: 0.625rem;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.file-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 3px;
  font-size: 0.625rem;
  font-weight: 600;
}

.file-badge-a { color: var(--color-success); background: rgba(63, 185, 80, 0.2); }
.file-badge-d { color: var(--color-error); background: rgba(248, 81, 73, 0.2); }
.file-badge-r { color: var(--color-warning); background: rgba(210, 153, 34, 0.2); }
.file-badge-m { color: var(--color-primary); background: rgba(88, 166, 255, 0.2); }
</style>

<template>
  <div class="changes-diff-pane">
    <div
      v-if="compareMode === 'branch' && branchDiffFiles.length > 0"
      class="diff-section"
    >
      <h3>Changes vs {{ branchLabel }}</h3>
      <DiffViewer
        ref="branchDiffViewer"
        :files="branchDiffFiles"
        section="branch"
        :selected-key="selectedKey"
        :external-expanded-state="getExpandedStateForSection('branch')"
        :default-expanded="false"
        :session-id="sessionId"
        @update:expanded-state="handleExpandedStateUpdate('branch', $event)"
        @rename-file="$emit('rename-file', 'branch', $event)"
        @delete-file="$emit('delete-file', 'branch', $event)"
      />
    </div>

    <div
      v-if="compareMode === 'branch' && branchDiffFiles.length > 0 && hasLocalChanges"
      class="local-changes-header"
    >
      <h3>Local Changes (uncommitted)</h3>
    </div>

    <div
      v-if="stagedFiles.length > 0"
      class="diff-section"
    >
      <h3>Staged Changes</h3>
      <DiffViewer
        ref="stagedDiffViewer"
        :files="stagedFiles"
        section="staged"
        :selected-key="selectedKey"
        :external-expanded-state="getExpandedStateForSection('staged')"
        :default-expanded="false"
        :session-id="sessionId"
        @update:expanded-state="handleExpandedStateUpdate('staged', $event)"
        @rename-file="$emit('rename-file', 'staged', $event)"
        @delete-file="$emit('delete-file', 'staged', $event)"
      />
    </div>

    <div
      v-if="unstagedFiles.length > 0"
      class="diff-section"
    >
      <h3>Unstaged Changes</h3>
      <DiffViewer
        ref="unstagedDiffViewer"
        :files="unstagedFiles"
        section="unstaged"
        :selected-key="selectedKey"
        :external-expanded-state="getExpandedStateForSection('unstaged')"
        :default-expanded="false"
        :session-id="sessionId"
        @update:expanded-state="handleExpandedStateUpdate('unstaged', $event)"
        @rename-file="$emit('rename-file', 'unstaged', $event)"
        @delete-file="$emit('delete-file', 'unstaged', $event)"
      />
    </div>

    <div
      v-if="untrackedFiles.length > 0"
      class="diff-section"
    >
      <h3>Untracked Files</h3>
      <DiffViewer
        ref="untrackedDiffViewer"
        :files="untrackedFiles"
        section="untracked"
        :selected-key="selectedKey"
        :external-expanded-state="getExpandedStateForSection('untracked')"
        :default-expanded="false"
        :session-id="sessionId"
        @update:expanded-state="handleExpandedStateUpdate('untracked', $event)"
        @rename-file="$emit('rename-file', 'untracked', $event)"
        @delete-file="$emit('delete-file', 'untracked', $event)"
      />
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import DiffViewer from './DiffViewer.vue';

defineProps({
  compareMode: { type: String, required: true },
  branchLabel: { type: String, required: true },
  branchDiffFiles: { type: Array, required: true },
  stagedFiles: { type: Array, required: true },
  unstagedFiles: { type: Array, required: true },
  untrackedFiles: { type: Array, required: true },
  hasLocalChanges: { type: Boolean, required: true },
  selectedKey: { type: String, default: '' },
  sessionId: { type: String, required: true },
  getExpandedStateForSection: { type: Function, required: true },
  handleExpandedStateUpdate: { type: Function, required: true },
});

defineEmits(['rename-file', 'delete-file']);

const branchDiffViewer = ref(null);
const stagedDiffViewer = ref(null);
const unstagedDiffViewer = ref(null);
const untrackedDiffViewer = ref(null);

function expandAll() {
  branchDiffViewer.value?.expandAll();
  stagedDiffViewer.value?.expandAll();
  unstagedDiffViewer.value?.expandAll();
  untrackedDiffViewer.value?.expandAll();
}

function collapseAll() {
  branchDiffViewer.value?.collapseAll();
  stagedDiffViewer.value?.collapseAll();
  unstagedDiffViewer.value?.collapseAll();
  untrackedDiffViewer.value?.collapseAll();
}

defineExpose({ expandAll, collapseAll });
</script>

<style scoped>
.diff-section {
  margin-bottom: 1.5rem;
}

.diff-section h3,
.local-changes-header h3 {
  font-size: 0.875rem;
  margin-bottom: 0.5rem;
  color: var(--color-text-soft);
}

.local-changes-header {
  margin-top: 1.5rem;
  margin-bottom: 0.5rem;
  padding-top: 1rem;
  border-top: 1px solid var(--color-border);
}

.local-changes-header h3 {
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0;
}
</style>

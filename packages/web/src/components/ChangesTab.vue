<template>
  <div class="changes-tab">
    <div
      v-if="initialLoading"
      class="loading-state"
    >
      <span class="loading-spinner" />
      Loading changes...
    </div>

    <div
      v-else-if="error && !hasLoaded"
      class="error-message"
    >
      {{ error }}
    </div>

    <template v-else>
      <GitStatusSummary
        :status="gitStatus"
        :summary-text="gitStatusSummary"
        :loading="loading || gitStatusLoading"
        :operation="syncOperation"
        :error="operationError || gitStatusError"
        @refresh-origin="handleRefreshOrigin"
        @push="handlePush"
        @pull="handlePull"
        @dismiss-error="operationError = null"
      />

      <!-- Toolbar: Show when there are changes OR a default branch exists -->
      <div
        v-if="hasChanges || defaultBranch"
        class="changes-toolbar"
      >
        <div class="mode-toggle">
          <button
            class="toggle-button"
            :class="{ active: compareMode === 'local' }"
            :disabled="loading"
            title="Show local changes (staged, unstaged, untracked)"
            @click="compareMode = 'local'"
          >
            Local Changes
          </button>
          <button
            v-if="defaultBranch"
            class="toggle-button"
            :class="{ active: compareMode === 'branch' }"
            :disabled="loading"
            :title="`Compare against ${defaultBranch}`"
            @click="compareMode = 'branch'"
          >
            {{ compareMode === 'branch' && loading ? '⟳' : '' }}
            Compare to {{ branchLabel }}
          </button>
        </div>
        <div
          v-if="hasChanges"
          class="toolbar-actions"
        >
          <button
            v-if="fileCount > 0"
            type="button"
            class="btn-link files-toggle"
            @click="treeOpen = !treeOpen"
          >
            {{ treeOpen ? 'Hide files' : `Files (${fileCount})` }}
          </button>
          <button
            class="btn-link"
            :disabled="loading"
            @click="toggleAllFiles"
          >
            {{ allExpanded ? 'Collapse All' : 'Expand All' }}
          </button>
        </div>
      </div>

      <!-- Empty state: Show when no changes in current mode -->
      <div
        v-if="!hasChanges"
        class="empty-state"
      >
        <p v-if="compareMode === 'local'">
          No local git changes to show.
        </p>
        <p
          v-if="compareMode === 'local'"
          class="empty-state-orientation"
        >
          Use Compare to main to review committed work against the default branch.
        </p>
        <p v-else>
          No differences from {{ branchLabel }}.
        </p>
      </div>

      <ChangesStage
        :open="treeOpen"
        :layout="isNarrow ? 'drawer' : 'dock'"
        :entries="treeEntries"
        :selected-key="selectedKey"
        @close="treeOpen = false"
        @select="selectTreeFile"
        @rename="openTreeRename"
        @delete="openTreeDelete"
      >
        <ChangesDiffPane
          ref="diffPane"
          :compare-mode="compareMode"
          :branch-label="branchLabel"
          :branch-diff-files="branchDiffFiles"
          :staged-files="stagedFiles"
          :unstaged-files="unstagedFiles"
          :untracked-files="untrackedFiles"
          :has-local-changes="Boolean(hasLocalChanges)"
          :selected-key="selectedKey"
          :session-id="sessionId"
          :get-expanded-state-for-section="getExpandedStateForSection"
          :handle-expanded-state-update="handleExpandedStateUpdate"
          @rename-file="fileActions.openRename"
          @delete-file="fileActions.openDelete"
        />
      </ChangesStage>
    </template>
    <WorktreeFileDialogs
      :dialog="fileActions.dialog.value"
      :path="fileActions.activeFile.value?.path || ''"
      :section="fileActions.activeFile.value?.section || ''"
      :draft="fileActions.renameDraft.value"
      :busy="fileActions.busy.value"
      @cancel="fileActions.cancelDialog"
      @confirm="confirmFileAction"
      @update:draft="fileActions.renameDraft.value = $event"
    />
    <PullConfirmModal
      :is-open="showPullConfirm"
      :loading="syncOperation === 'pull'"
      :branch="gitStatus?.currentBranch"
      :upstream="gitStatus?.upstreamBranch"
      :behind-count="gitStatus?.behindCount || 0"
      :ahead-count="gitStatus?.aheadCount || 0"
      :local-change-count="gitStatus?.localChangeCount || 0"
      @cancel="showPullConfirm = false"
      @confirm="executeSync('pull')"
    />
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { api } from '../api/ApiClient.js';
import { parseDiff } from '../utils/diffParser.js';
import { collectDiffEntries } from '../utils/diffFileTree.js';
import ChangesDiffPane from './ChangesDiffPane.vue';
import ChangesStage from './ChangesStage.vue';
import WorktreeFileDialogs from './WorktreeFileDialogs.vue';
import GitStatusSummary from './GitStatusSummary.vue';
import PullConfirmModal from './PullConfirmModal.vue';
import { useUiStore } from '../stores/ui.js';
import { useWorktreeFileActions } from '../composables/useWorktreeFileActions.js';

const props = defineProps({
  sessionId: { type: String, required: true },
  gitStatus: { type: Object, default: null },
  gitStatusSummary: { type: String, default: 'Git status unknown' },
  gitStatusLoading: { type: Boolean, default: false },
  gitStatusError: { type: [Object, String], default: null },
  refreshGitStatus: { type: Function, default: null },
  applyGitStatus: { type: Function, default: null },
});

const emit = defineEmits(['update:fileCount', 'refreshGitStatus']);

const branchDiff = ref('');
const staged = ref('');
const unstaged = ref('');
const untracked = ref('');
const loading = ref(false);
const error = ref(null);
const compareMode = ref('local');
const defaultBranch = ref(null);
const hasLoaded = ref(false);
const syncOperation = ref(null);
const showPullConfirm = ref(false);
const operationError = ref(null);
const uiStore = useUiStore();
const diffPane = ref(null);
const treeOpen = ref(false);
const isNarrow = ref(false);
const selectedKey = ref('');
const fileActions = useWorktreeFileActions({
  getSessionId: () => props.sessionId,
  fetchChanges,
  refreshGitStatus: () => {
    emit('refreshGitStatus');
    return props.refreshGitStatus ? props.refreshGitStatus({ fetch: false }) : null;
  },
  setOperationError: (message) => {
    operationError.value = message;
  },
  uiStore,
});

const initialLoading = computed(() => loading.value && !hasLoaded.value);

// Per-mode state tracking for expand/collapse
// Keys in expandedFiles are "section:filepath", e.g., "staged:src/api.js"
const modeState = ref({
  local: {
    hasBeenViewed: false,
    expandedFiles: {},
  },
  branch: {
    hasBeenViewed: false,
    expandedFiles: {},
  },
});

const branchDiffFiles = computed(() => parseDiff(branchDiff.value));
const stagedFiles = computed(() => parseDiff(staged.value));
const unstagedFiles = computed(() => parseDiff(unstaged.value));
const untrackedFiles = computed(() => parseDiff(untracked.value));
const treeEntries = computed(() => collectDiffEntries({
  branch: compareMode.value === 'branch' ? branchDiffFiles.value : [],
  staged: stagedFiles.value,
  unstaged: unstagedFiles.value,
  untracked: untrackedFiles.value,
}));
const hasLocalChanges = computed(() => staged.value || unstaged.value || untracked.value);
const hasChanges = computed(() => {
  if (compareMode.value === 'branch') {
    return branchDiff.value || hasLocalChanges.value;
  }
  return hasLocalChanges.value;
});
const fileCount = computed(() => {
  if (compareMode.value === 'branch') {
    // In branch mode, count branch diff files + local changes
    return (
      branchDiffFiles.value.length +
      stagedFiles.value.length +
      unstagedFiles.value.length +
      untrackedFiles.value.length
    );
  }
  // In local mode, only count local changes
  return stagedFiles.value.length + unstagedFiles.value.length + untrackedFiles.value.length;
});
const branchLabel = computed(() => {
  if (!defaultBranch.value) return 'branch';
  // Extract branch name from 'origin/main' or 'origin/master'
  const parts = defaultBranch.value.split('/');
  return parts[parts.length - 1];
});

// Computed: allExpanded based on actual file states in current mode
const allExpanded = computed(() => {
  const currentState = modeState.value[compareMode.value];
  if (!currentState.hasBeenViewed) return false; // First view = all collapsed

  const expandedStates = Object.values(currentState.expandedFiles);
  if (expandedStates.length === 0) return false;

  return expandedStates.every((isExpanded) => isExpanded);
});

// Get expanded state for a specific section's files
function getExpandedStateForSection(section) {
  const currentMode = compareMode.value;
  const state = modeState.value[currentMode];
  const sectionState = {};

  // Filter expandedFiles for this section
  Object.entries(state.expandedFiles).forEach(([key, value]) => {
    if (key.startsWith(`${section}:`)) {
      const filePath = key.substring(section.length + 1);
      sectionState[filePath] = value;
    }
  });

  return sectionState;
}

// Update expanded state for a file
function updateFileExpandedState(mode, key, isExpanded) {
  modeState.value[mode].expandedFiles[key] = isExpanded;
}

// Handle state updates from DiffViewer
function handleExpandedStateUpdate(section, newState) {
  const currentMode = compareMode.value;
  Object.entries(newState).forEach(([filePath, isExpanded]) => {
    const key = `${section}:${filePath}`;
    modeState.value[currentMode].expandedFiles[key] = isExpanded;
  });
}

// Initialize state for files in a section (if not already initialized)
function initializeFilesState(mode, section, files) {
  const state = modeState.value[mode];
  files.forEach((file) => {
    const key = `${section}:${file.displayPath}`;
    if (state.expandedFiles[key] === undefined) {
      // Default to collapsed on first view
      state.expandedFiles[key] = false;
    }
  });
}

// Initialize mode state after fetching changes
function initializeModeState(mode) {
  const state = modeState.value[mode];
  if (!state.hasBeenViewed) {
    state.hasBeenViewed = true;
  }

  // Initialize files based on mode
  if (mode === 'branch') {
    initializeFilesState(mode, 'branch', branchDiffFiles.value);
  }
  initializeFilesState(mode, 'staged', stagedFiles.value);
  initializeFilesState(mode, 'unstaged', unstagedFiles.value);
  initializeFilesState(mode, 'untracked', untrackedFiles.value);
}

// Emit file count whenever it changes
watch(fileCount, (count) => emit('update:fileCount', count), { immediate: true });

function syncNarrow() {
  isNarrow.value = window.matchMedia('(max-width: 767px)').matches;
}

function onTreeKey(event) {
  if (event.key === 'Escape') treeOpen.value = false;
}

function selectTreeFile(entry) {
  selectedKey.value = entry.key;
  modeState.value[compareMode.value].expandedFiles[entry.key] = true;
  if (isNarrow.value) treeOpen.value = false;
  nextTick(() => {
    const escaped = window.CSS?.escape ? window.CSS.escape(entry.key) : entry.key;
    document.querySelector(`[data-file-key="${escaped}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

function openTreeRename(entry) {
  fileActions.openRename(entry.section, entry);
}

function openTreeDelete(entry) {
  fileActions.openDelete(entry.section, entry);
}

function confirmFileAction() {
  if (fileActions.dialog.value === 'delete') fileActions.confirmDelete();
  else fileActions.confirmRename();
}

function toggleAllFiles() {
  const targetState = !allExpanded.value;
  const state = modeState.value[compareMode.value];
  Object.keys(state.expandedFiles).forEach((key) => {
    state.expandedFiles[key] = targetState;
  });
  if (targetState) diffPane.value?.expandAll();
  else diffPane.value?.collapseAll();
}

async function fetchChanges() {
  loading.value = true;
  error.value = null;
  try {
    const changes = await api.getSessionChanges(
      props.sessionId,
      compareMode.value,
      compareMode.value === 'branch' ? defaultBranch.value : null
    );
    branchDiff.value = changes.branchDiff || '';
    staged.value = changes.staged || '';
    unstaged.value = changes.unstaged || '';
    untracked.value = changes.untracked || '';

    // Initialize mode state for the current mode after data is available
    initializeModeState(compareMode.value);
    hasLoaded.value = true;
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

async function handleRefreshOrigin() {
  if (syncOperation.value) return;
  emit('refreshGitStatus');
  await Promise.all([
    props.refreshGitStatus ? props.refreshGitStatus({ fetch: true }) : null,
    fetchChanges(),
  ]);
}

function syncErrorMessage(syncError, operation) {
  if (syncError?.message) return syncError.message;
  return `${operation === 'push' ? 'Push' : 'Pull'} failed. Try again after checking the worktree and origin.`;
}

function handlePush() {
  executeSync('push');
}

function handlePull() {
  if (syncOperation.value) return;
  if ((props.gitStatus?.localChangeCount || 0) > 0 || (props.gitStatus?.aheadCount || 0) > 0) {
    showPullConfirm.value = true;
    return;
  }
  executeSync('pull');
}

async function executeSync(operation) {
  // Disabled controls alone cannot prevent two synchronous click handlers from
  // observing the old render, so keep this guard at the request boundary.
  if (syncOperation.value) return;
  const sessionId = props.sessionId;
  syncOperation.value = operation;
  operationError.value = null;
  showPullConfirm.value = false;
  try {
    const result = operation === 'push'
      ? await api.pushSessionBranch(sessionId)
      : await api.pullSessionBranch(sessionId);
    if (props.sessionId !== sessionId) return;
    props.applyGitStatus?.(result.gitStatus, sessionId);
    uiStore.success(result.summary || `${operation === 'push' ? 'Pushed' : 'Pulled'} ${result.branch}.`);
  } catch (syncError) {
    if (props.sessionId !== sessionId) return;
    operationError.value = syncErrorMessage(syncError, operation);
    if (syncError?.gitStatus) props.applyGitStatus?.(syncError.gitStatus, sessionId);
    uiStore.error(operationError.value);
  } finally {
    if (props.sessionId === sessionId) {
      await Promise.all([
        props.refreshGitStatus ? props.refreshGitStatus({ fetch: true }) : null,
        fetchChanges(),
      ]);
      syncOperation.value = null;
    }
  }
}

// Fetch the default branch for comparison
async function fetchDefaultBranch() {
  try {
    const response = await api.getSessionDefaultBranch(props.sessionId);
    defaultBranch.value = response.branch;
  } catch (err) {
    // Silently fail - compare mode is optional
    console.warn('Failed to fetch default branch:', err.message);
  }
}

// Watch for compareMode changes and refetch
watch(compareMode, () => {
  selectedKey.value = '';
  fetchChanges();
});

onMounted(() => {
  syncNarrow();
  window.matchMedia('(max-width: 767px)').addEventListener('change', syncNarrow);
  window.addEventListener('keydown', onTreeKey);
  Promise.all([fetchDefaultBranch(), fetchChanges()]);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onTreeKey);
  window.matchMedia('(max-width: 767px)').removeEventListener('change', syncNarrow);
});

// Expose for testing
defineExpose({
  fetchChanges,
  branchDiff,
  staged,
  unstaged,
  untracked,
  loading,
  error,
  hasChanges,
  hasLocalChanges,
  branchDiffFiles,
  stagedFiles,
  unstagedFiles,
  untrackedFiles,
  fileCount,
  compareMode,
  defaultBranch,
  branchLabel,
  modeState,
  allExpanded,
  toggleAllFiles,
  executeSync,
  handlePush,
  handlePull,
  syncOperation,
  operationError,
  updateFileExpandedState,
  getExpandedStateForSection,
});
</script>

<style scoped>
.changes-tab {
  padding: 1rem 0;
}

.loading-state {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  justify-content: center;
  padding: 2rem;
}

.error-message {
  color: var(--color-error);
  padding: 1rem;
  background-color: rgba(248, 81, 73, 0.1);
  border-radius: var(--border-radius);
}

.empty-state {
  text-align: center;
  padding: 2rem;
  color: var(--color-text-soft);
}

.empty-state-orientation {
  margin-top: 0.5rem;
  font-size: 0.8125rem;
}

.changes-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.75rem;
  flex-wrap: wrap;
}

.mode-toggle {
  display: flex;
  gap: 0.25rem;
  background-color: var(--color-background-soft);
  border-radius: 4px;
  padding: 0.25rem;
}

.toggle-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 2.375rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid transparent;
  background-color: transparent;
  color: var(--color-text-soft);
  cursor: pointer;
  font-size: 0.875rem;
  border-radius: 3px;
  transition: all 0.2s ease-out;
  white-space: nowrap;
  flex-shrink: 0;
}

.toggle-button:hover:not(:disabled) {
  background-color: rgba(255, 255, 255, 0.05);
  color: var(--color-text);
}

.toggle-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.toggle-button.active {
  background-color: color-mix(in srgb, var(--color-primary) 14%, transparent);
  color: var(--color-text);
  border-color: var(--color-primary);
  font-weight: 600;
}

.toggle-button.active:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--color-primary) 20%, transparent);
}

.btn-link {
  background: none;
  border: none;
  color: var(--color-primary);
  cursor: pointer;
  font-size: 0.875rem;
  padding: 0.25rem 0.5rem;
  min-height: 2.75rem;
  display: flex;
  align-items: center;
}

.btn-link:hover:not(:disabled) {
  text-decoration: underline;
}

.btn-link:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.diff-section {
  margin-bottom: 1.5rem;
}

.diff-section h3 {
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
  color: var(--color-text-soft);
  margin: 0;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

</style>

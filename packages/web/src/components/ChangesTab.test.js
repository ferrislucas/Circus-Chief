import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { nextTick, defineComponent } from 'vue';

// Mock the API - MUST be before imports that use it
vi.mock('../api/ApiClient.js', () => ({
  api: {
    getSessionChanges: vi
      .fn()
      .mockResolvedValue({ branchDiff: '', staged: '', unstaged: '', untracked: '' }),
    getSessionDefaultBranch: vi.fn().mockResolvedValue({ branch: null }),
    pullSessionBranch: vi.fn().mockResolvedValue({
      operation: 'pull',
      branch: 'feature',
      summary: 'Pulled origin/feature.',
      gitStatus: { currentBranch: 'feature', upstreamBranch: 'origin/feature', localChangeCount: 1, behindCount: 0 },
    }),
    pushSessionBranch: vi.fn(),
    renameWorktreeFile: vi.fn().mockResolvedValue({ ok: true }),
    deleteWorktreeFile: vi.fn().mockResolvedValue({ ok: true }),
  },
}));

// Import AFTER mocks are set up
import ChangesTab from './ChangesTab.vue';
import { api } from '../api/ApiClient.js';

describe('ChangesTab', () => {
  let consoleError;

  beforeEach(() => {
    vi.clearAllMocks();
    // Suppress console.error for refs warnings during $forceUpdate
    consoleError = console.error;
    console.error = vi.fn();
  });

  afterEach(() => {
    console.error = consoleError;
  });

  // Custom DiffViewer stub that properly exposes methods for refs
  const DiffViewerStub = defineComponent({
    name: 'DiffViewer',
    props: ['files', 'expandAll', 'externalExpandedState', 'defaultExpanded'],
    emits: ['update:expandedState'],
    setup(props, { expose, emit }) {
      expose({
        collapseAll: () => {
          // When using external state, emit the update
          if (props.externalExpandedState !== null && props.files) {
            const newState = {};
            props.files.forEach((file) => {
              newState[file.displayPath] = false;
            });
            emit('update:expandedState', newState);
          }
        },
        expandAll: () => {
          // When using external state, emit the update
          if (props.externalExpandedState !== null && props.files) {
            const newState = {};
            props.files.forEach((file) => {
              newState[file.displayPath] = true;
            });
            emit('update:expandedState', newState);
          }
        },
        isFileExpanded: (index) => {
          if (props.externalExpandedState !== null && props.files && props.files[index]) {
            const filePath = props.files[index].displayPath;
            return props.externalExpandedState[filePath] ?? props.defaultExpanded;
          }
          return props.expandAll ?? true;
        },
      });
      return () => null;
    },
  });

  // Use mount with custom stub for DiffViewer
  function mountComponent(props = { sessionId: 'test-session' }) {
    // Create a DOM element to attach to - helps with rendering in jsdom
    const div = document.createElement('div');
    document.body.appendChild(div);

    return mount(ChangesTab, {
      props,
      attachTo: div,
      global: {
        stubs: {
          DiffViewer: DiffViewerStub,
        },
      },
    });
  }

  // Helper to flush all async updates and force DOM re-render
  async function flushAll(wrapper) {
    await flushPromises();
    await nextTick();
    await wrapper.vm.$nextTick();
    // Force Vue to re-render with updated state
    await wrapper.vm.$forceUpdate();
    await nextTick();
    // Multiple update cycles to ensure v-if conditions re-evaluate
    await wrapper.vm.$forceUpdate();
    await nextTick();
  }

  it('requires confirmation before a dirty pull and sends the confirmed request', async () => {
    const applyGitStatus = vi.fn();
    const wrapper = mountComponent({
      sessionId: 'test-session',
      gitStatus: {
        currentBranch: 'feature',
        upstreamBranch: 'origin/feature',
        localChangeCount: 1,
        aheadCount: 0,
        behindCount: 1,
      },
      applyGitStatus,
    });
    await flushAll(wrapper);

    await wrapper.findComponent({ name: 'GitStatusSummary' }).vm.$emit('pull');
    await nextTick();
    const modal = wrapper.findComponent({ name: 'PullConfirmModal' });
    expect(document.body.textContent).toContain('Your worktree has 1 uncommitted local change.');
    expect(api.pullSessionBranch).not.toHaveBeenCalled();

    await modal.vm.$emit('cancel');
    await nextTick();
    expect(api.pullSessionBranch).not.toHaveBeenCalled();

    await wrapper.findComponent({ name: 'GitStatusSummary' }).vm.$emit('pull');
    await nextTick();
    await modal.vm.$emit('confirm');
    await flushAll(wrapper);

    expect(api.pullSessionBranch).toHaveBeenCalledWith('test-session');
    expect(applyGitStatus).toHaveBeenCalledWith(expect.objectContaining({ localChangeCount: 1 }), 'test-session');
  });

  it('shows loading state while fetching', async () => {
    let resolvePromise;
    const pendingPromise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    // Override the default mock with a pending promise
    api.getSessionChanges.mockImplementation(() => pendingPromise);

    const wrapper = mountComponent();

    // Wait for component to update after onMounted sets loading = true
    await nextTick();
    await wrapper.vm.$forceUpdate();
    await nextTick();

    // The loading state should show while the promise is pending
    expect(wrapper.find('.loading-state').exists()).toBe(true);

    // Clean up by resolving the promise
    resolvePromise({ staged: '', unstaged: '', untracked: '' });
    await flushPromises();
  });

  it('fetches changes on mount', async () => {
    api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

    mountComponent();

    // Called with sessionId, compareMode ('local'), and branch (null)
    expect(api.getSessionChanges).toHaveBeenCalledWith('test-session', 'local', null);
  });

  it('displays staged changes when present', async () => {
    const diffString = [
      'diff --git a/file.js b/file.js',
      'index 1234567..abcdefg 100644',
      '--- a/file.js',
      '+++ b/file.js',
      '@@ -1,3 +1,4 @@',
      ' const x = 1;',
      '+const newLine = 2;',
      ' const y = 3;',
    ].join('\n');

    // Clear any default and set the test-specific mock
    api.getSessionChanges.mockReset();
    api.getSessionChanges.mockResolvedValue({
      staged: diffString,
      unstaged: '',
      untracked: '',
    });

    const wrapper = mountComponent();

    await flushAll(wrapper);

    // Verify component state is correctly updated
    expect(wrapper.vm.staged).toBe(diffString);
    expect(wrapper.vm.loading).toBe(false);
    expect(wrapper.vm.hasChanges).toBeTruthy();
    // Verify the computed stagedFiles is correctly parsed
    expect(wrapper.vm.stagedFiles).toHaveLength(1);
    expect(wrapper.vm.stagedFiles[0].displayPath).toBe('file.js');
    expect(wrapper.vm.stagedFiles[0].additions).toBe(1);
    expect(wrapper.vm.stagedFiles[0].deletions).toBe(0);
  });

  it('displays unstaged changes when present', async () => {
    const unstagedDiff = [
      'diff --git a/other.js b/other.js',
      'index 1234567..abcdefg 100644',
      '--- a/other.js',
      '+++ b/other.js',
      '@@ -1,4 +1,3 @@',
      ' const a = 1;',
      '-const removedLine = 2;',
      ' const b = 3;',
    ].join('\n');

    api.getSessionChanges.mockResolvedValue({
      staged: '',
      unstaged: unstagedDiff,
      untracked: '',
    });

    const wrapper = mountComponent();

    await flushAll(wrapper);

    // Verify component state is correctly updated
    expect(wrapper.vm.unstaged).toBe(unstagedDiff);
    expect(wrapper.vm.loading).toBe(false);
    expect(wrapper.vm.hasChanges).toBeTruthy();
    // Verify the computed unstagedFiles is correctly parsed
    expect(wrapper.vm.unstagedFiles).toHaveLength(1);
    expect(wrapper.vm.unstagedFiles[0].displayPath).toBe('other.js');
    expect(wrapper.vm.unstagedFiles[0].additions).toBe(0);
    expect(wrapper.vm.unstagedFiles[0].deletions).toBe(1);
  });

  it('displays both staged and unstaged changes', async () => {
    const stagedDiff = [
      'diff --git a/staged.js b/staged.js',
      'index 1234567..abcdefg 100644',
      '--- a/staged.js',
      '+++ b/staged.js',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '+const stagedLine = 2;',
    ].join('\n');

    const unstagedDiff = [
      'diff --git a/unstaged.js b/unstaged.js',
      'index 1234567..abcdefg 100644',
      '--- a/unstaged.js',
      '+++ b/unstaged.js',
      '@@ -1,2 +1,3 @@',
      ' const a = 1;',
      '+const unstagedLine = 2;',
    ].join('\n');

    api.getSessionChanges.mockResolvedValue({
      staged: stagedDiff,
      unstaged: unstagedDiff,
      untracked: '',
    });

    const wrapper = mountComponent();

    await flushAll(wrapper);

    // Verify component state correctly has both staged and unstaged
    expect(wrapper.vm.staged).toBe(stagedDiff);
    expect(wrapper.vm.unstaged).toBe(unstagedDiff);
    expect(wrapper.vm.hasChanges).toBeTruthy();
    // Verify both computed files arrays are correctly parsed
    expect(wrapper.vm.stagedFiles).toHaveLength(1);
    expect(wrapper.vm.stagedFiles[0].displayPath).toBe('staged.js');
    expect(wrapper.vm.unstagedFiles).toHaveLength(1);
    expect(wrapper.vm.unstagedFiles[0].displayPath).toBe('unstaged.js');
  });

  it('displays empty state when no changes', async () => {
    api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });
    api.getSessionDefaultBranch.mockResolvedValue({ branch: null });

    const wrapper = mountComponent();

    await flushAll(wrapper);

    // Toolbar should NOT show when there are no changes and no defaultBranch
    expect(wrapper.find('.changes-toolbar').exists()).toBe(false);
    expect(wrapper.text()).toContain('No local git changes to show');
  });

  it('displays untracked files when present', async () => {
    const untrackedDiff = [
      'diff --git a/new-file.txt b/new-file.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new-file.txt',
      '@@ -0,0 +1,2 @@',
      '+Hello World',
      '+This is a new file',
      'diff --git a/another-file.js b/another-file.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/another-file.js',
      '@@ -0,0 +1 @@',
      '+console.log("test");',
    ].join('\n');

    api.getSessionChanges.mockResolvedValue({
      staged: '',
      unstaged: '',
      untracked: untrackedDiff,
    });

    const wrapper = mountComponent();

    // Wait for the async API call to complete and all Vue updates
    await flushPromises();
    await nextTick();
    await flushPromises(); // Extra flush for async response processing
    await flushAll(wrapper);

    // Verify the component state - untrackedFiles should be parsed correctly
    // This is the core functionality - parsing untracked files from diff output
    expect(wrapper.vm.untrackedFiles).toHaveLength(2);
    expect(wrapper.vm.untrackedFiles[0].displayPath).toBe('new-file.txt');
    expect(wrapper.vm.untrackedFiles[0].isNew).toBe(true);
    expect(wrapper.vm.untrackedFiles[0].additions).toBe(2);
    expect(wrapper.vm.untrackedFiles[1].displayPath).toBe('another-file.js');
    expect(wrapper.vm.untrackedFiles[1].isNew).toBe(true);
    expect(wrapper.vm.untrackedFiles[1].additions).toBe(1);

    // Verify hasChanges is truthy when untracked files are present
    expect(wrapper.vm.hasChanges).toBeTruthy();

    // Verify fileCount includes untracked files
    expect(wrapper.vm.fileCount).toBe(2);
  });

  it('displays error message on failure', async () => {
    api.getSessionChanges.mockRejectedValue(new Error('Network error'));

    const wrapper = mountComponent();

    await flushAll(wrapper);

    expect(wrapper.text()).toContain('Network error');
  });

  it('uses sessionId prop for API call', async () => {
    api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

    mountComponent({ sessionId: 'custom-session-id' });

    await flushPromises();

    // Called with sessionId, compareMode ('local'), and branch (null)
    expect(api.getSessionChanges).toHaveBeenCalledWith('custom-session-id', 'local', null);
  });

  it('handles null staged/unstaged values', async () => {
    api.getSessionChanges.mockResolvedValue({ staged: null, unstaged: null, untracked: null });
    api.getSessionDefaultBranch.mockResolvedValue({ branch: null });

    const wrapper = mountComponent();

    await flushAll(wrapper);

    expect(wrapper.text()).toContain('No local git changes to show');
  });

  describe('branch comparison feature', () => {
    it('renders mode toggle buttons when changes are present', async () => {
      const stagedDiff = [
        'diff --git a/file.js b/file.js',
        'index 1234567..abcdefg 100644',
        '--- a/file.js',
        '+++ b/file.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({ staged: stagedDiff, unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // The mode toggle should exist when there are changes
      expect(wrapper.find('.mode-toggle').exists()).toBe(true);
      expect(wrapper.text()).toContain('Local Changes');
    });

    it('has compareMode state defaulting to local', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify compareMode ref exists and defaults to 'local'
      expect(wrapper.vm.compareMode).toBe('local');
    });

    it('has defaultBranch state', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify defaultBranch ref exists (defaults to null)
      expect(wrapper.vm.defaultBranch).toBe(null);
    });

    it('has branchLabel computed property', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify branchLabel computed exists (returns 'branch' when defaultBranch is null)
      expect(wrapper.vm.branchLabel).toBe('branch');
    });

    it('calls getSessionChanges with sessionId, compareMode, and branch', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      mountComponent({ sessionId: 'test-session' });

      await flushPromises();

      // Should call with sessionId, compareMode ('local'), and branch (null)
      expect(api.getSessionChanges).toHaveBeenCalledWith('test-session', 'local', null);
      expect(api.getSessionChanges).toHaveBeenCalledTimes(1);
    });

    it('passes compareMode and branch to API', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify the API was called with all three parameters
      expect(api.getSessionChanges).toHaveBeenCalledWith('test-session', 'local', null);
      // Check the call signature - should have 3 arguments
      const calls = api.getSessionChanges.mock.calls;
      expect(calls[0]).toHaveLength(3); // sessionId, compareMode, branch
    });

    it('refetches on compareMode changes', async () => {
      const stagedDiff = [
        'diff --git a/file.js b/file.js',
        'index 1234567..abcdefg 100644',
        '--- a/file.js',
        '+++ b/file.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({ staged: stagedDiff, unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Clear the mock to verify additional calls are made
      api.getSessionChanges.mockClear();
      api.getSessionChanges.mockResolvedValue({ staged: stagedDiff, unstaged: '', untracked: '' });

      // Change the compareMode
      wrapper.vm.compareMode = 'branch';
      await flushAll(wrapper);

      // Additional API call should be made with new compareMode
      expect(api.getSessionChanges).toHaveBeenCalledWith('test-session', 'branch', null);
      expect(api.getSessionChanges).toHaveBeenCalledTimes(1);
    });

    it('toolbar shows mode toggle when there are changes', async () => {
      const stagedDiff = [
        'diff --git a/file.js b/file.js',
        'index 1234567..abcdefg 100644',
        '--- a/file.js',
        '+++ b/file.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({ staged: stagedDiff, unstaged: '', untracked: '' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      const toolbar = wrapper.find('.changes-toolbar');
      expect(toolbar.exists()).toBe(true);

      // Should have mode toggle button + Expand/Collapse button
      const buttons = toolbar.findAll('button');
      // At least 2 buttons: Local Changes + Expand/Collapse All
      // (Compare to branch button only shows if defaultBranch is set)
      expect(buttons.length).toBeGreaterThanOrEqual(2);
      expect(toolbar.text()).toContain('Local Changes');
      expect(toolbar.text()).toMatch(/Expand All|Collapse All/);
    });

    it('computes branchLabel from defaultBranch', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // Set defaultBranch to 'origin/main'
      wrapper.vm.defaultBranch = 'origin/main';
      await nextTick();

      expect(wrapper.vm.branchLabel).toBe('main');

      // Set defaultBranch to 'origin/master'
      wrapper.vm.defaultBranch = 'origin/master';
      await nextTick();

      expect(wrapper.vm.branchLabel).toBe('master');
    });

    it('shows toolbar with compare button when no local changes but defaultBranch exists', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Toolbar should show when there's a defaultBranch, even without local changes
      const toolbar = wrapper.find('.changes-toolbar');
      expect(toolbar.exists()).toBe(true);

      // Should have both mode toggle buttons
      const buttons = toolbar.findAll('button');
      expect(buttons.length).toBe(2);
      expect(toolbar.text()).toContain('Local Changes');
      expect(toolbar.text()).toContain('Compare to main');

      // Should NOT show the Expand/Collapse button when there are no changes
      expect(toolbar.text()).not.toContain('Expand All');
      expect(toolbar.text()).not.toContain('Collapse All');
      expect(wrapper.find('.toolbar-actions').exists()).toBe(false);
    });

    it('allows switching to branch compare mode when no local changes', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Clear the mock to track the new call
      api.getSessionChanges.mockClear();
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      // Click the "Compare to main" button
      const compareButton = wrapper.findAll('.toggle-button')[1];
      await compareButton.trigger('click');
      await flushAll(wrapper);

      // Should have called API with 'branch' compare mode
      expect(api.getSessionChanges).toHaveBeenCalledWith('test-session', 'branch', 'origin/main');
      expect(wrapper.vm.compareMode).toBe('branch');
    });

    it('displays mode-aware empty state message', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Start in local mode
      expect(wrapper.vm.compareMode).toBe('local');
      expect(wrapper.text()).toContain('No local git changes to show');

      // Clear the mock and switch to branch mode
      api.getSessionChanges.mockClear();
      api.getSessionChanges.mockResolvedValue({ staged: '', unstaged: '', untracked: '' });

      wrapper.vm.compareMode = 'branch';
      await flushAll(wrapper);

      // Empty message should change for branch mode
      expect(wrapper.text()).toContain('No differences from main');
    });
  });

  describe('fileCount', () => {
    it('computes fileCount as sum of all file types', async () => {
      const stagedDiff = [
        'diff --git a/staged1.js b/staged1.js',
        'index 1234567..abcdefg 100644',
        '--- a/staged1.js',
        '+++ b/staged1.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
      ].join('\n');

      const unstagedDiff = [
        'diff --git a/unstaged1.js b/unstaged1.js',
        'index 1234567..abcdefg 100644',
        '--- a/unstaged1.js',
        '+++ b/unstaged1.js',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+const b = 2;',
        'diff --git a/unstaged2.js b/unstaged2.js',
        'index 1234567..abcdefg 100644',
        '--- a/unstaged2.js',
        '+++ b/unstaged2.js',
        '@@ -1,2 +1,3 @@',
        ' const c = 1;',
        '+const d = 2;',
      ].join('\n');

      const untrackedDiff = [
        'diff --git a/new.js b/new.js',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/new.js',
        '@@ -0,0 +1 @@',
        '+console.log("new");',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiff,
        unstaged: unstagedDiff,
        untracked: untrackedDiff,
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // 1 staged + 2 unstaged + 1 untracked = 4
      expect(wrapper.vm.fileCount).toBe(4);
    });

    it('returns 1 when single staged file', async () => {
      const stagedDiff = [
        'diff --git a/file.js b/file.js',
        'index 1234567..abcdefg 100644',
        '--- a/file.js',
        '+++ b/file.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiff,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      expect(wrapper.vm.fileCount).toBe(1);
    });

    it('returns 0 when no changes', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: '',
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      expect(wrapper.vm.fileCount).toBe(0);
    });
  });

  describe('branchDiff feature', () => {
    it('has branchDiff state', async () => {
      api.getSessionChanges.mockResolvedValue({
        branchDiff: '',
        staged: '',
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify branchDiff ref exists and defaults to empty string
      expect(wrapper.vm.branchDiff).toBe('');
    });

    it('has branchDiffFiles computed property', async () => {
      api.getSessionChanges.mockResolvedValue({
        branchDiff: '',
        staged: '',
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify branchDiffFiles computed property exists
      expect(wrapper.vm.branchDiffFiles).toBeDefined();
      expect(wrapper.vm.branchDiffFiles).toEqual([]);
    });

    it('has hasLocalChanges computed property', async () => {
      api.getSessionChanges.mockResolvedValue({
        branchDiff: '',
        staged: '',
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // Verify hasLocalChanges computed property exists
      expect(wrapper.vm.hasLocalChanges).toBeDefined();
      expect(wrapper.vm.hasLocalChanges).toBeFalsy();
    });

    it('parses branchDiff when present', async () => {
      const branchDiff = [
        'diff --git a/feature.js b/feature.js',
        'index 1234567..abcdefg 100644',
        '--- a/feature.js',
        '+++ b/feature.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const newFeature = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({
        branchDiff,
        staged: '',
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      expect(wrapper.vm.branchDiff).toBe(branchDiff);
      expect(wrapper.vm.branchDiffFiles).toHaveLength(1);
      expect(wrapper.vm.branchDiffFiles[0].displayPath).toBe('feature.js');
    });

    it('shows branchDiff as separate section from staged/unstaged', async () => {
      const branchDiff = [
        'diff --git a/committed.js b/committed.js',
        'index 1234567..abcdefg 100644',
        '--- a/committed.js',
        '+++ b/committed.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+committed change',
      ].join('\n');

      const staged = [
        'diff --git a/staged.js b/staged.js',
        'index 1234567..abcdefg 100644',
        '--- a/staged.js',
        '+++ b/staged.js',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+local staged change',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({
        branchDiff,
        staged,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // branchDiffFiles should contain committed changes
      expect(wrapper.vm.branchDiffFiles).toHaveLength(1);
      expect(wrapper.vm.branchDiffFiles[0].displayPath).toBe('committed.js');

      // stagedFiles should contain local staged changes
      expect(wrapper.vm.stagedFiles).toHaveLength(1);
      expect(wrapper.vm.stagedFiles[0].displayPath).toBe('staged.js');
    });

    it('hasChanges is true when only branchDiff has content in branch mode', async () => {
      const branchDiff = [
        'diff --git a/feature.js b/feature.js',
        'index 1234567..abcdefg 100644',
        '--- a/feature.js',
        '+++ b/feature.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({
        branchDiff,
        staged: '',
        unstaged: '',
        untracked: '',
      });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // In local mode, hasChanges should be falsy (no local changes)
      expect(wrapper.vm.compareMode).toBe('local');
      expect(wrapper.vm.hasChanges).toBeFalsy();
      expect(wrapper.vm.hasLocalChanges).toBeFalsy();

      // Switch to branch mode
      wrapper.vm.compareMode = 'branch';
      await flushAll(wrapper);

      // In branch mode, hasChanges should be truthy (branchDiff has content)
      expect(wrapper.vm.hasChanges).toBeTruthy();
      expect(wrapper.vm.hasLocalChanges).toBeFalsy();
    });

    it('fileCount includes branchDiff files in branch mode', async () => {
      const branchDiff = [
        'diff --git a/feature1.js b/feature1.js',
        'index 1234567..abcdefg 100644',
        '--- a/feature1.js',
        '+++ b/feature1.js',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '+const y = 2;',
        'diff --git a/feature2.js b/feature2.js',
        'index 1234567..abcdefg 100644',
        '--- a/feature2.js',
        '+++ b/feature2.js',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+const b = 2;',
      ].join('\n');

      const staged = [
        'diff --git a/local.js b/local.js',
        'index 1234567..abcdefg 100644',
        '--- a/local.js',
        '+++ b/local.js',
        '@@ -1,2 +1,3 @@',
        ' const z = 1;',
        '+const w = 2;',
      ].join('\n');

      api.getSessionChanges.mockResolvedValue({
        branchDiff,
        staged,
        unstaged: '',
        untracked: '',
      });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();

      await flushAll(wrapper);

      // In local mode, fileCount should only count local changes (1 staged)
      expect(wrapper.vm.compareMode).toBe('local');
      expect(wrapper.vm.fileCount).toBe(1);

      // Switch to branch mode
      wrapper.vm.compareMode = 'branch';
      await nextTick();

      // In branch mode, fileCount should include branchDiff (2) + staged (1) = 3
      expect(wrapper.vm.fileCount).toBe(3);
    });
  });

  describe('per-mode state management', () => {
    const stagedDiffFixture = `diff --git a/file1.js b/file1.js
index 1234567..abcdefg 100644
--- a/file1.js
+++ b/file1.js
@@ -1,2 +1,3 @@
 const x = 1;
+const y = 2;`;

    const twoFileDiffFixture = `diff --git a/file1.js b/file1.js
index 1234567..abcdefg 100644
--- a/file1.js
+++ b/file1.js
@@ -1,2 +1,3 @@
 const x = 1;
+const y = 2;
diff --git a/file2.js b/file2.js
index 1234567..abcdefg 100644
--- a/file2.js
+++ b/file2.js
@@ -1,2 +1,3 @@
 const a = 1;
+const b = 2;`;

    const branchDiffFixture = `diff --git a/feature.js b/feature.js
index 1234567..abcdefg 100644
--- a/feature.js
+++ b/feature.js
@@ -1,2 +1,3 @@
 const feature = 1;
+const newFeature = 2;`;

    it('initializes modeState with local and branch entries', async () => {
      api.getSessionChanges.mockResolvedValue({ staged: stagedDiffFixture, unstaged: '', untracked: '' });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      expect(wrapper.vm.modeState).toBeDefined();
      expect(wrapper.vm.modeState.local).toBeDefined();
      expect(wrapper.vm.modeState.branch).toBeDefined();
      expect(wrapper.vm.modeState.local.hasBeenViewed).toBe(true); // local is viewed on mount
      expect(wrapper.vm.modeState.branch.hasBeenViewed).toBe(false);
    });

    it('marks mode as viewed when first switched to', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
        branchDiff: branchDiffFixture,
      });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      expect(wrapper.vm.modeState.branch.hasBeenViewed).toBe(false);

      wrapper.vm.compareMode = 'branch';
      await flushAll(wrapper);

      expect(wrapper.vm.modeState.branch.hasBeenViewed).toBe(true);
    });

    it('initializes files as collapsed on first view of a mode', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
        branchDiff: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // First view of local mode: files should be collapsed
      const localState = wrapper.vm.modeState.local;
      const expandedValues = Object.values(localState.expandedFiles);
      expect(expandedValues.every((v) => v === false)).toBe(true);
    });

    it('preserves local mode state when switching to branch mode and back', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: twoFileDiffFixture,
        unstaged: '',
        untracked: '',
        branchDiff: branchDiffFixture,
      });
      api.getSessionDefaultBranch.mockResolvedValue({ branch: 'origin/main' });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // Update the state to have one file expanded
      wrapper.vm.updateFileExpandedState('local', 'staged:file1.js', true);
      wrapper.vm.updateFileExpandedState('local', 'staged:file2.js', false);

      // Switch to branch mode
      wrapper.vm.compareMode = 'branch';
      await flushAll(wrapper);

      // Switch back to local mode
      wrapper.vm.compareMode = 'local';
      await flushAll(wrapper);

      // State should be preserved
      expect(wrapper.vm.modeState.local.expandedFiles['staged:file1.js']).toBe(true);
      expect(wrapper.vm.modeState.local.expandedFiles['staged:file2.js']).toBe(false);
    });
  });

  describe('allExpanded computed property', () => {
    const twoFileDiffFixture = `diff --git a/file1.js b/file1.js
index 1234567..abcdefg 100644
--- a/file1.js
+++ b/file1.js
@@ -1,2 +1,3 @@
 const x = 1;
+const y = 2;
diff --git a/file2.js b/file2.js
index 1234567..abcdefg 100644
--- a/file2.js
+++ b/file2.js
@@ -1,2 +1,3 @@
 const a = 1;
+const b = 2;`;

    it('returns false when all files are collapsed', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: twoFileDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // All files start collapsed on first view
      expect(wrapper.vm.allExpanded).toBe(false);
    });

    it('returns false when some files are expanded and some collapsed', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: twoFileDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // Expand one file, leave other collapsed
      wrapper.vm.updateFileExpandedState('local', 'staged:file1.js', true);
      wrapper.vm.updateFileExpandedState('local', 'staged:file2.js', false);

      expect(wrapper.vm.allExpanded).toBe(false);
    });

    it('returns true when all files are expanded', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: twoFileDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // Expand all files
      wrapper.vm.updateFileExpandedState('local', 'staged:file1.js', true);
      wrapper.vm.updateFileExpandedState('local', 'staged:file2.js', true);

      expect(wrapper.vm.allExpanded).toBe(true);
    });
  });

  describe('toggleAllFiles', () => {
    const twoFileDiffFixture = `diff --git a/file1.js b/file1.js
index 1234567..abcdefg 100644
--- a/file1.js
+++ b/file1.js
@@ -1,2 +1,3 @@
 const x = 1;
+const y = 2;
diff --git a/file2.js b/file2.js
index 1234567..abcdefg 100644
--- a/file2.js
+++ b/file2.js
@@ -1,2 +1,3 @@
 const a = 1;
+const b = 2;`;

    it('expands all files when called and files are collapsed', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: twoFileDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // Initially collapsed
      expect(wrapper.vm.allExpanded).toBe(false);

      wrapper.vm.toggleAllFiles();
      await flushAll(wrapper);

      expect(wrapper.vm.allExpanded).toBe(true);
      // All files in state should be expanded
      const localState = wrapper.vm.modeState.local;
      Object.values(localState.expandedFiles).forEach((expanded) => {
        expect(expanded).toBe(true);
      });
    });

    it('collapses all files when called and files are expanded', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: twoFileDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      // Expand all first
      wrapper.vm.toggleAllFiles();
      await flushAll(wrapper);
      expect(wrapper.vm.allExpanded).toBe(true);

      // Now collapse all
      wrapper.vm.toggleAllFiles();
      await flushAll(wrapper);

      expect(wrapper.vm.allExpanded).toBe(false);
    });
  });

  describe('Expand All/Collapse All button text sync', () => {
    const stagedDiffFixture = `diff --git a/file1.js b/file1.js
index 1234567..abcdefg 100644
--- a/file1.js
+++ b/file1.js
@@ -1,2 +1,3 @@
 const x = 1;
+const y = 2;`;

    it('shows "Expand All" when files are collapsed', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      const buttons = wrapper.findAll('.btn-link');
      const button = buttons.find(b => b.text().includes('Expand All') || b.text().includes('Collapse All'));
      expect(button.text()).toBe('Expand All');
    });

    it('shows "Collapse All" when all files are expanded', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      wrapper.vm.toggleAllFiles(); // expand all
      await flushAll(wrapper);

      const buttons = wrapper.findAll('.btn-link');
      const button = buttons.find(b => b.text().includes('Expand All') || b.text().includes('Collapse All'));
      expect(button.text()).toBe('Collapse All');
    });
  });

  describe('unified refresh button', () => {
    const stagedDiffFixture = `diff --git a/file1.js b/file1.js
index 1234567..abcdefg 100644
--- a/file1.js
+++ b/file1.js
@@ -1,2 +1,3 @@
 const x = 1;
+const y = 2;`;

    it('renders exactly one refresh control on the tab', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      expect(wrapper.find('.refresh-button').exists()).toBe(false);
      const refreshButtons = wrapper.findAll('button').filter(button => button.text().includes('Refresh'));
      expect(refreshButtons).toHaveLength(1);
      expect(refreshButtons[0].classes()).toContain('refresh-origin-button');
    });

    it('banner refresh triggers git status refresh and changes refresh', async () => {
      const refreshGitStatus = vi.fn().mockResolvedValue();
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent({
        sessionId: 'test-session',
        refreshGitStatus,
      });
      await flushAll(wrapper);

      api.getSessionChanges.mockClear();
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const refreshButton = wrapper.find('.refresh-origin-button');
      await refreshButton.trigger('click');
      await flushAll(wrapper);

      expect(refreshGitStatus).toHaveBeenCalledWith({ fetch: true });
      expect(refreshGitStatus).toHaveBeenCalledTimes(1);
      expect(api.getSessionChanges).toHaveBeenCalledWith('test-session', 'local', null);
      expect(api.getSessionChanges).toHaveBeenCalledTimes(1);
    });

    it('banner refresh button is disabled and shows spinner while changes refresh is pending', async () => {
      const refreshGitStatus = vi.fn().mockResolvedValue();
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent({
        sessionId: 'test-session',
        refreshGitStatus,
      });
      await flushAll(wrapper);

      // Make next API call return a pending promise
      let resolveRefresh;
      api.getSessionChanges.mockImplementation(() => new Promise((resolve) => {
        resolveRefresh = resolve;
      }));

      const refreshButton = wrapper.find('.refresh-origin-button');
      await refreshButton.trigger('click');
      await nextTick();
      await wrapper.vm.$forceUpdate();
      await nextTick();

      // Button should be disabled
      expect(refreshButton.attributes('disabled')).toBeDefined();
      // Spinner should be visible
      expect(refreshButton.find('.loading-spinner').exists()).toBe(true);

      // Resolve the pending promise
      resolveRefresh({ staged: stagedDiffFixture, unstaged: '', untracked: '' });
      await flushAll(wrapper);

      // After loading completes, spinner should be gone
      const refreshedButton = wrapper.find('.refresh-origin-button');
      expect(refreshedButton.find('.loading-spinner').exists()).toBe(false);
    });

    it('updates data after refresh completes', async () => {
      const file2Diff = `diff --git a/file2.js b/file2.js
index 1234567..abcdefg 100644
--- a/file2.js
+++ b/file2.js
@@ -1,2 +1,3 @@
 const a = 1;
+const b = 2;`;

      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent();
      await flushAll(wrapper);

      expect(wrapper.vm.stagedFiles[0].displayPath).toBe('file1.js');

      // Mock to return different data on refresh
      api.getSessionChanges.mockResolvedValue({
        staged: file2Diff,
        unstaged: '',
        untracked: '',
      });

      const refreshButton = wrapper.find('.refresh-origin-button');
      await refreshButton.trigger('click');
      await flushAll(wrapper);

      expect(wrapper.vm.stagedFiles[0].displayPath).toBe('file2.js');
    });

    it('banner refresh button is disabled and shows spinner when git status loading is true', async () => {
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent({
        sessionId: 'test-session',
        gitStatusLoading: true,
      });
      await flushAll(wrapper);

      const refreshButton = wrapper.find('.refresh-origin-button');
      expect(refreshButton.attributes('disabled')).toBeDefined();
      expect(refreshButton.find('.loading-spinner').exists()).toBe(true);

      await wrapper.setProps({ gitStatusLoading: false });
      await flushAll(wrapper);

      const refreshedButton = wrapper.find('.refresh-origin-button');
      expect(refreshedButton.attributes('disabled')).toBeUndefined();
      expect(refreshedButton.find('.loading-spinner').exists()).toBe(false);
    });

    it('shows initial loading state on first mount', async () => {
      let resolvePromise;
      api.getSessionChanges.mockImplementation(() => new Promise((resolve) => {
        resolvePromise = resolve;
      }));

      const wrapper = mountComponent();

      await nextTick();
      await wrapper.vm.$forceUpdate();
      await nextTick();

      // Full loading state should be shown
      expect(wrapper.find('.loading-state').exists()).toBe(true);
      // Toolbar should NOT be shown
      expect(wrapper.find('.changes-toolbar').exists()).toBe(false);

      // Resolve the promise
      resolvePromise({ staged: '', unstaged: '', untracked: '' });
      await flushAll(wrapper);

      // After loading, the toolbar may or may not appear depending on data
      // but the loading state should be gone
      expect(wrapper.find('.loading-state').exists()).toBe(false);
    });

    it('keeps toolbar visible during banner refresh after initial load', async () => {
      const refreshGitStatus = vi.fn().mockResolvedValue();
      api.getSessionChanges.mockResolvedValue({
        staged: stagedDiffFixture,
        unstaged: '',
        untracked: '',
      });

      const wrapper = mountComponent({
        sessionId: 'test-session',
        refreshGitStatus,
      });
      await flushAll(wrapper);

      // Toolbar should be visible after initial load
      expect(wrapper.find('.changes-toolbar').exists()).toBe(true);

      // Make next API call return a pending promise
      let resolveRefresh;
      api.getSessionChanges.mockImplementation(() => new Promise((resolve) => {
        resolveRefresh = resolve;
      }));

      const refreshButton = wrapper.find('.refresh-origin-button');
      await refreshButton.trigger('click');
      await nextTick();
      await wrapper.vm.$forceUpdate();
      await nextTick();

      // Toolbar should STILL be visible during refresh
      expect(wrapper.find('.changes-toolbar').exists()).toBe(true);
      // Full loading state should NOT be shown during refresh
      expect(wrapper.find('.loading-state').exists()).toBe(false);

      // Resolve to clean up
      resolveRefresh({ staged: stagedDiffFixture, unstaged: '', untracked: '' });
      await flushAll(wrapper);
    });
  });
});

describe('ChangesTab file tree', () => {
  const diff = [
    'diff --git a/src/keep.js b/src/keep.js',
    '--- a/src/keep.js',
    '+++ b/src/keep.js',
    '@@ -1 +1,2 @@',
    ' const x = 1;',
    '+const y = 2;',
  ].join('\n');

  function narrowMedia() {
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: String(query).includes('767'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  }

  async function mountWithDiff(props = {}) {
    api.getSessionChanges.mockResolvedValue({ staged: diff, unstaged: '', untracked: '' });
    const wrapper = mount(ChangesTab, {
      props: { sessionId: 'test-session', ...props },
      global: { stubs: { DiffViewer: true } },
    });
    await flushPromises();
    await nextTick();
    return wrapper;
  }

  it('keeps the tree collapsed until Files is opened', async () => {
    const wrapper = await mountWithDiff();
    expect(wrapper.find('.files-toggle').text()).toBe('Files (1)');
    expect(wrapper.find('.diff-file-tree').exists()).toBe(false);
    await wrapper.find('.files-toggle').trigger('click');
    expect(wrapper.find('.diff-file-tree').exists()).toBe(true);
    expect(wrapper.find('.changes-stage').classes()).toContain('is-docked');
    expect(wrapper.text()).toContain('keep.js');
  });

  it('opens a drawer on a narrow viewport and closes it when a file is chosen', async () => {
    narrowMedia();
    const wrapper = await mountWithDiff();
    await wrapper.find('.files-toggle').trigger('click');
    expect(wrapper.find('.tree-scrim').exists()).toBe(true);
    expect(wrapper.find('.changes-stage').classes()).toContain('is-drawer');
    await wrapper.find('.tree-file .tree-row').trigger('click');
    expect(wrapper.find('.diff-file-tree').exists()).toBe(false);
    expect(wrapper.vm.modeState.local.expandedFiles['staged:src/keep.js']).toBe(true);
  });

  it('renames through the dialog and refreshes changes', async () => {
    const refreshGitStatus = vi.fn();
    const wrapper = await mountWithDiff({ refreshGitStatus });
    await wrapper.find('.files-toggle').trigger('click');
    await wrapper.find('[aria-label="Actions for src/keep.js"]').trigger('click');
    await wrapper.findAll('button').find((button) => button.text() === 'Rename').trigger('click');
    expect(wrapper.text()).toContain('Tracked files are staged');
    await wrapper.find('.wt-path-input').setValue('src/lib/keep.js');
    await wrapper.findAll('.wt-dialog-actions button').find((button) => button.text() === 'Rename').trigger('click');
    await flushPromises();
    expect(api.renameWorktreeFile).toHaveBeenCalledWith('test-session', 'src/keep.js', 'src/lib/keep.js');
    expect(refreshGitStatus).toHaveBeenCalled();
    expect(api.getSessionChanges.mock.calls.length).toBeGreaterThan(1);
  });

  it('does not delete when confirmation is cancelled and shows a rename error', async () => {
    api.renameWorktreeFile.mockRejectedValueOnce(new Error('Destination already exists'));
    const wrapper = await mountWithDiff();
    await wrapper.find('.files-toggle').trigger('click');
    await wrapper.find('[aria-label="Actions for src/keep.js"]').trigger('click');
    await wrapper.findAll('button').find((button) => button.text() === 'Delete').trigger('click');
    await wrapper.findAll('.wt-dialog-actions button').find((button) => button.text() === 'Cancel').trigger('click');
    expect(api.deleteWorktreeFile).not.toHaveBeenCalled();

    await wrapper.find('[aria-label="Actions for src/keep.js"]').trigger('click');
    await wrapper.findAll('button').find((button) => button.text() === 'Rename').trigger('click');
    await wrapper.findAll('.wt-dialog-actions button').find((button) => button.text() === 'Rename').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Destination already exists');
  });
});


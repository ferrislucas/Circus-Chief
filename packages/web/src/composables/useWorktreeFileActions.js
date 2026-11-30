import { ref } from 'vue';
import { api } from '../api/ApiClient.js';

export function useWorktreeFileActions({ getSessionId, fetchChanges, refreshGitStatus, setOperationError, uiStore }) {
  const dialog = ref(null);
  const renameDraft = ref('');
  const activeFile = ref(null);
  const busy = ref(false);

  function openRename(section, file) {
    activeFile.value = {
      section,
      path: file.displayPath || file.path,
      isDeleted: Boolean(file.isDeleted),
    };
    renameDraft.value = activeFile.value.path;
    dialog.value = 'rename';
  }

  function openDelete(section, file) {
    activeFile.value = {
      section,
      path: file.displayPath || file.path,
      isDeleted: Boolean(file.isDeleted),
    };
    dialog.value = 'delete';
  }

  function cancelDialog() {
    if (busy.value) return;
    dialog.value = null;
  }

  async function refreshAfterMutation() {
    await fetchChanges();
    if (refreshGitStatus) await refreshGitStatus();
  }

  async function confirmRename() {
    const file = activeFile.value;
    const sessionId = getSessionId();
    if (!file || busy.value) return;
    busy.value = true;
    try {
      await api.renameWorktreeFile(sessionId, file.path, renameDraft.value.trim());
      if (getSessionId() !== sessionId) return;
      dialog.value = null;
      setOperationError(null);
      uiStore.success(`Renamed ${file.path}`);
      await refreshAfterMutation();
    } catch (error) {
      if (getSessionId() !== sessionId) return;
      setOperationError(error.message);
      uiStore.error(error.message);
    } finally {
      if (getSessionId() === sessionId) busy.value = false;
    }
  }

  async function confirmDelete() {
    const file = activeFile.value;
    const sessionId = getSessionId();
    if (!file || busy.value) return;
    busy.value = true;
    try {
      await api.deleteWorktreeFile(sessionId, file.path);
      if (getSessionId() !== sessionId) return;
      dialog.value = null;
      setOperationError(null);
      uiStore.success(`Deleted ${file.path}`);
      await refreshAfterMutation();
    } catch (error) {
      if (getSessionId() !== sessionId) return;
      setOperationError(error.message);
      uiStore.error(error.message);
    } finally {
      if (getSessionId() === sessionId) busy.value = false;
    }
  }

  return {
    dialog,
    renameDraft,
    activeFile,
    busy,
    openRename,
    openDelete,
    cancelDialog,
    confirmRename,
    confirmDelete,
  };
}

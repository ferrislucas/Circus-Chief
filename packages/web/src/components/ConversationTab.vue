<template>
  <div
    class="conversation-tab"
    tabindex="-1"
    :class="{ 'connection-stale': isStale }"
  >
    <!-- Stale content badge -->
    <StaleBadge :is-stale="isStale" />

    <!-- Conversation tab bar (FR-10–FR-15): tabs, rename/delete, `+` -->
    <ConversationTabs
      v-if="!isScheduledForFuture"
      :session-id="sessionId"
      :hide-new-conversation="hideNewConversation"
    />

    <ConversationMessages
      ref="conversationMessagesRef"
      :session-id="sessionId"
      :is-draft="isDraft"
      :is-scheduled-draft="isScheduledDraft"
      :session-status="sessionsStore.currentSession?.status"
      :scroll-container-ref="scrollContainerRef"
      :sticky-header-ref="stickyHeaderRef"
      @fork="handleForkMessage"
      @switch-fork="handleSwitchFork"
    />

    <!-- Todo drawer - only shows when todos exist -->
    <TodoDrawer />

    <AgentPromptCard
      :prompt="promptsStore.promptFor(sessionId)"
      :submitting="promptsStore.isSubmitting(sessionId)"
      @respond="promptsStore.respond(sessionId, $event)"
    />

    <RunningState
      v-if="sessionsStore.currentSession?.status === 'running'"
      :active-model-display-name="activeModelDisplayName"
      :stopping="stopping"
      :work-logs="unassociatedWorkLogs"
      :partial-thinking="sessionsStore.partialThinking"
      :next-template="nextTemplate"
      :project-id="sessionsStore.currentSession?.projectId"
      @stop="handleStop"
    />

    <InputForm
      v-if="canSendMessage || isRunning || isScheduledForFuture"
      ref="inputFormRef"
      :session-id="sessionId"
      :model-value="input"
      :selected-model="selectedModel"
      :selected-provider-id="selectedProviderId"
      :can-send-message="canSendMessage"
      :is-draft="isDraft"
      :is-scheduled-draft="isScheduledDraft"
      :is-scheduled-for-future="isScheduledForFuture"
      :sending="sending || startingNow"
      :restarting="restarting"
      :toggling-thinking="togglingThinking"
      :save-status="saveStatus"
      :input-has-content="inputHasContent"
      :thinking-enabled="sessionsStore.currentSession?.thinkingEnabled"
      :working-directory="workingDirectory"
      :project-id="sessionsStore.currentSession?.projectId"
      :current-template-id="sessionsStore.currentSession?.nextTemplateId"
      :session-status="sessionsStore.currentSession?.status"
      :auto-reschedule-enabled="sessionsStore.currentSession?.autoRescheduleEnabled"
      :scheduled-at="sessionsStore.currentSession?.scheduledAt"
      :send-button-disabled-reason="sendButtonDisabledReason"
      :is-send-disabled="isSendDisabled"
      :auto-send-pending-prompt="sessionsStore.currentSession?.autoSendPendingPrompt ?? false"
      @update:model-value="input = $event"
      @update:selected-model="selectedModel = $event"
      @update:selected-provider-id="selectedProviderId = $event"
      @model-selected="onUserModelSelected"
      @submit="handleFormSubmit"
      @auto-send-toggle="handleAutoSendToggle"
      @input="handleInput"
      @quick-response-insert="handleQuickResponseInsert"
      @apply-template="handleApplyTemplate"
      @update:attached-files="attachedFiles = $event"
      @open-slash-command="showSlashCommandWizard = true"
      @thinking-toggle="handleThinkingToggle"
      @open-schedule="showScheduleModal = true"
      @open-auto-reschedule="showAutoRescheduleModal = true"
      @template-change="handleTemplateChange"
      @prompt-focus="$emit('prompt-focus', $event)"
      @prompt-blur="$emit('prompt-blur', $event)"
    />

    <!-- Scheduling Info Panel (scheduled countdown + auto-reschedule status) -->
    <SchedulingInfo
      v-if="showSchedulingInfo"
      :session="sessionsStore.currentSession"
    />

    <!-- Schedule Session Modal -->
    <ScheduleSessionModal
      v-model:is-open="showScheduleModal"
      :session-id="sessionId"
      :prompt="input"
      @close="closeScheduleModal"
    />

    <!-- Auto-Reschedule Modal -->
    <AutoRescheduleModal
      :is-open="showAutoRescheduleModal"
      :session="sessionsStore.currentSession"
      @close="showAutoRescheduleModal = false"
      @saved="showAutoRescheduleModal = false"
    />

    <!-- Slash Command Wizard Modal -->
    <SlashCommandWizard
      v-model:is-open="showSlashCommandWizard"
      :working-directory="workingDirectory"
      mode="insert"
      @insert="handleSlashCommandInsert"
    />
  </div>
</template>

<script setup>
import { ref, computed, nextTick, watch, onMounted, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import { formatDistanceToNow } from 'date-fns';
import { useInjectedSessionsStore } from '../composables/useOverlayStore.js';
import { useUiStore } from '../stores/ui.js';
import { useTemplatesStore } from '../stores/templates.js';
import { useProjectDefaultsStore } from '../stores/projectDefaults.js';
import { useModelInfo } from '../composables/useModelInfo.js';
import { useDraftSaving, shouldRestoreServerDraft } from '../composables/useDraftSaving.js';
import { useSessionControl } from '../composables/useSessionControl.js';
import { createQuickResponseInsert } from '../composables/useQuickResponseInsert.js';
import './ConversationTab.css';
import { useScheduleStartNow } from '../composables/useScheduleStartNow.js';
import { useConnectionStatus } from '../composables/useConnectionStatus.js';
import { appendTemplatePromptValue, buildTemplateSettingsFields, resolveTemplateProviderId } from '../utils/templateApply.js';
import TodoDrawer from './TodoDrawer.vue';
import ConversationTabs from './ConversationTabs.vue';
import ConversationMessages from './ConversationMessages.vue';
import { NATIVE_FORK_TOAST, REPLAY_FORK_TOAST } from '../utils/conversationForkHelpers.js';
import InputForm from './InputForm.vue';
import RunningState from './RunningState.vue';
import ScheduleSessionModal from './ScheduleSessionModal.vue';
import AutoRescheduleModal from './AutoRescheduleModal.vue';
import SchedulingInfo from './SchedulingInfo.vue';
import SlashCommandWizard from './SlashCommandWizard.vue';
import StaleBadge from './StaleBadge.vue';
import AgentPromptCard from './AgentPromptCard.vue';
import { useSessionPromptsStore } from '../stores/sessionPrompts.js';
import { useProjectsStore } from '../stores/projects.js';
import { useProvidersStore } from '../stores/providers.js';
import { isTierRef, useTiersStore } from '../stores/tiers.js';
import { useModelSelectionPersist } from '../composables/useModelSelectionPersist.js';
import { useFollowUpModel } from '../composables/useFollowUpModel.js';

const props = defineProps({
  sessionId: { type: String, required: true },
  scrollContainerRef: { type: Object, default: null },
  stickyHeaderRef: { type: Object, default: null },
  hideNewConversation: { type: Boolean, default: false },
  /**
   * Initial scroll target after mount.
   * - 'bottom' (default): scroll to the bottom of the conversation.
   * - 'latest-agent-turn': scroll to the last assistant message,
   *   falling back to bottom if no assistant messages exist.
   */
  initialScrollTarget: {
    type: String,
    default: 'bottom',
    validator: (v) => ['bottom', 'latest-agent-turn'].includes(v),
  },
});

defineEmits(['prompt-focus', 'prompt-blur']);

const sessionsStore = useInjectedSessionsStore();
const providersStore = useProvidersStore();
const uiStore = useUiStore();
const templatesStore = useTemplatesStore();
const defaultsStore = useProjectDefaultsStore();
const projectsStore = useProjectsStore();
const tiersStore = useTiersStore();
const { getModelDisplayName } = useModelInfo();
const { isStale } = useConnectionStatus();
const route = useRoute();
const promptsStore = useSessionPromptsStore();

// Session control composable
const {
  sending, stopping, restarting, togglingThinking,
  handleStop, handleRestart, handleStart, handleSend, handleThinkingToggle,
} = useSessionControl({
  getSessionId: () => props.sessionId,
});
const { startingNow, startScheduledNow } = useScheduleStartNow(sessionsStore, () => sessionsStore.currentSession?.id);

// Local state
const input = ref('');
const showScheduleModal = ref(false);
const showAutoRescheduleModal = ref(false);
const showSlashCommandWizard = ref(false);
const inputFormRef = ref(null);
const conversationMessagesRef = ref(null);
const attachedFiles = ref([]);
const selectedModel = ref(null);
const selectedProviderId = ref(null);

// Picker persistence restores the accepted follow-up intent on rollback.
let onModelPickReverted = () => {};
const { pauseModelPersist, resumeModelPersist, selectionPending } = useModelSelectionPersist({
  getSessionId: () => props.sessionId,
  selectedModel,
  selectedProviderId,
  sessionsStore,
  providersStore,
  uiStore,
  onRevert: (explicit) => onModelPickReverted(explicit),
});
const { onUserModelSelected, onModelPickReverted: clearFollowUpPick, followUpSelection } = useFollowUpModel({
  getSessionId: () => props.sessionId,
  sessionsStore,
  providersStore,
  defaultsStore,
  selectedModel,
  selectedProviderId,
  pauseModelPersist,
  resumeModelPersist,
});
onModelPickReverted = clearFollowUpPick;

// Draft saving composable
const {
  saveStatus,
  saveError,
  handleInput,
  savePendingPrompt,
  flush: flushDraft,
  cancel: cancelDraft,
  clear: clearDraft,
} = useDraftSaving({
  input,
  canSendMessage: computed(() => canSendMessage.value),
  isRunning: computed(() => isRunning.value),
  getSessionId: () => props.sessionId,
});

const isStopping = computed(() => sessionsStore.currentSession?.stopping === true);

const canSendMessage = computed(() => {
  if (isStopping.value) return false;
  const status = sessionsStore.currentSession?.status;
  return status === 'waiting' || status === 'scheduled' || status === 'stopped' || status === 'error';
});

const isRunning = computed(() => sessionsStore.currentSession?.status === 'running');

const isDraft = computed(() => {
  if (!sessionsStore.currentSession) return false;
  return sessionsStore.isDraftSession(sessionsStore.currentSession);
});

const isScheduledDraft = computed(() => {
  if (!sessionsStore.currentSession) return false;
  return sessionsStore.isScheduledDraft(sessionsStore.currentSession);
});

const activeModelDisplayName = computed(() => {
  const session = sessionsStore.currentSession;
  if (!session) return null;
  const model = session.model;
  if (!model) return null;

  // When the session is bound to a tier, display the resolved concrete model
  // (the one actually running) with a tier annotation (F24).
  if (isTierRef(model)) {
    const tierId = model.slice('tier::'.length);
    const tier = tiersStore.getById(tierId);
    const tierLabel = tier ? `Tier: ${tier.name}` : 'Tier';

    // Prefer the stored resolved model — it's what the agent is actually using
    const resolvedModel = session.resolvedModel;
    if (resolvedModel) {
      return `${getModelDisplayName(resolvedModel)} (${tierLabel})`;
    }
    // Fallback: tier name only when no resolved model is available yet
    return tierLabel;
  }

  return getModelDisplayName(model);
});

const unassociatedWorkLogs = computed(() => sessionsStore.getUnassociatedWorkLogs);

const inputHasContent = computed(() => input.value.trim().length > 0);

// True while ANY schedule mutation (Start Now, Edit save, Cancel) is in
// flight for the current session, regardless of which control triggered it
// (e.g. SchedulingInfo's Cancel button, rendered alongside this form). See
// `scheduleMutationInFlight` in perSessionGetters.js. Optional-chained like
// `hasRecentSend` elsewhere in this file, since some store test doubles
// don't implement every getter.
const scheduleMutationInFlight = computed(() =>
  Boolean(sessionsStore.currentSession?.id && sessionsStore.scheduleMutationInFlight?.(sessionsStore.currentSession.id))
);

const submitBlocked = computed(() => isRunning.value || selectionPending.value);
const isSendDisabled = computed(() => {
  if (isStale.value || selectionPending.value) return true;
  return !inputHasContent.value || sending.value || scheduleMutationInFlight.value;
});

const sendButtonDisabledReason = computed(() => {
  if (isStale.value) {
    return 'Waiting for connection...';
  }
  if (isStopping.value) {
    return 'Previous turn is still shutting down. Try again once it has stopped.';
  }
  if (!inputHasContent.value) {
    return 'Enter a message to send';
  }
  if (sending.value) {
    return 'Message is being sent...';
  }
  if (scheduleMutationInFlight.value) {
    return 'Schedule action in progress...';
  }
  return null;
});

const isScheduledForFuture = computed(() => sessionsStore.isScheduledDraft(sessionsStore.currentSession));

const showSchedulingInfo = computed(() =>
  sessionsStore.currentSession?.status === 'scheduled' && Boolean(sessionsStore.currentSession.scheduledAt)
);

const nextTemplate = computed(() => {
  const templateId = sessionsStore.currentSession?.nextTemplateId;
  if (!templateId) return null;
  return templatesStore.getTemplateById(templateId);
});

const workingDirectory = computed(() => {
  const session = sessionsStore.currentSession;
  if (!session) {
    console.debug('[workingDirectory] No current workspace');
    return null;
  }

  if (session.gitWorktree) {
    console.debug('[workingDirectory] Using workspace.gitWorktree:', session.gitWorktree);
    return session.gitWorktree;
  }

  let project = projectsStore.currentProject;
  if ((!project || project.id !== session.projectId) && session.projectId) {
    console.debug('[workingDirectory] currentProject mismatch or null, falling back to getProjectById');
    project = projectsStore.getProjectById(session.projectId);
  }
  const result = project?.workingDirectory || null;
  console.debug('[workingDirectory] Using project.workingDirectory:', result, 'from project:', project?.id);
  return result;
});

// Statuses that legitimately expect a standing draft on mount.
const RESTORE_ALLOWED_STATUSES = new Set(['waiting', 'scheduled', 'stopped', 'error', 'running']);

/**
 * Compute the initial `input.value` on mount.
 *
 * Critically, skips the restore entirely if we just sent a prompt for this
 * session. Otherwise an overlay remount / session switch / overlay reopen
 * within the TTL window would re-populate the textarea with the prompt we
 * just sent (the "ghost prompt" bug).
 */
function restoreInitialInput() {
  const session = sessionsStore.currentSession;
  const recentlySent = sessionsStore.hasRecentSend?.(session?.id) ?? false;
  if (recentlySent) return;

  const pending = session?.pendingPrompt;
  const statusAllowsRestore = Boolean(session) && (isDraft.value || RESTORE_ALLOWED_STATUSES.has(session?.status));

  // Mount-time hydration is async and can resolve after the user has already
  // typed when the server is slow (overlay session switch under load). The
  // in-memory text is newer than the server draft, so never clobber it: a
  // silent wipe would make Send submit an empty prompt, which the
  // empty-prompt guard drops without feedback.
  if (!shouldRestoreServerDraft(input.value)) return;

  if (pending && statusAllowsRestore) {
    // No imperative DOM write — ResizableTextarea's watch(modelValue)
    // syncs the DOM when `input.value` changes.
    input.value = pending;
    return;
  }
  if (isDraft.value && sessionsStore.messages.length > 0) {
    const userMessage = sessionsStore.messages.find(msg => msg.role === 'user');
    if (userMessage) input.value = userMessage.content;
  }
}

// Lifecycle
onMounted(async () => {
  try {
    await promptsStore.hydrate(props.sessionId);
  } catch (error) {
    console.debug('Failed to load pending agent prompt:', error);
  }
  restoreInitialInput();

  if (sessionsStore.conversations.length === 0 ||
      sessionsStore.conversations[0]?.sessionId !== props.sessionId) {
    await sessionsStore.fetchConversations(props.sessionId);
  }

  if (sessionsStore.currentSession?.projectId) {
    const projectId = sessionsStore.currentSession.projectId;
    templatesStore.fetchProjectTemplates(projectId);

    try {
      await projectsStore.fetchProject(projectId);
    } catch (err) {
      console.error('Failed to fetch project:', err);
    }
  }

  await sessionsStore.fetchWorkLogs(props.sessionId);

  const convId = route.query.conv;
  if (convId && convId !== sessionsStore.activeConversationId) {
    await sessionsStore.switchConversation(props.sessionId, convId);
  }

  scrollToInitialTarget();
});

/**
 * Perform the initial scroll after all async mount work completes.
 * Respects the `initialScrollTarget` prop:
 * - 'latest-agent-turn': scroll to the last assistant message, falling
 *   back to bottom if no assistant messages exist.
 * - 'bottom': always scroll to the bottom.
 */
function scrollToInitialTarget() {
  if (props.initialScrollTarget === 'latest-agent-turn') {
    const hasAssistant = sessionsStore.messages.some(m => m.role === 'assistant');
    if (hasAssistant) {
      conversationMessagesRef.value?.scrollToClaudesTurn?.();
      return;
    }
  }
  conversationMessagesRef.value?.scrollToBottom?.(true);
}

onUnmounted(() => {
  // Flush any pending draft save immediately before the component is destroyed.
  // This ensures drafts typed within the debounce window (500ms) are not lost
  // when the overlay closes or the user switches sessions.
  flushDraft();
  sessionsStore.clearWorkLogs();
});

// Statuses that indicate a session has terminated
const terminalStatuses = new Set(['stopped', 'error', 'completed']);

// Check whether the local input should be cleared when a run ends.
//
// If the session was Sent/Started within the last 5 s (`hasRecentSend`), we
// clear unconditionally — this guarantees the "ghost prompt" cleanup runs
// even if the session object's `pendingPrompt` is momentarily stale from a
// late-arriving WS frame. Otherwise we fall back to the original behavior:
// only clear when the server has no pending prompt and no auto-send is
// queued.
function shouldClearInputAfterRun(session, inputVal) {
  if (!session || !inputVal) return false;
  if (sessionsStore.hasRecentSend?.(session.id)) return true;
  return !session.pendingPrompt && !session.autoSendPendingPrompt;
}

// Re-fetch messages and work logs when session status changes from running to waiting/completed
watch(
  () => sessionsStore.currentSession?.status,
  async (newStatus, oldStatus) => {
    // Only react if currentSession matches this tab's session.
    // When the overlay switches currentSession to a child session,
    // the parent's ConversationTab must not react to the child's status changes.
    if (sessionsStore.currentSession?.id !== props.sessionId) return;

    if (oldStatus === 'running' && (newStatus === 'waiting' || newStatus === 'completed')) {
      console.debug(`[CONV] Status changed from ${oldStatus} to ${newStatus}, refetching messages and work logs`);
      sessionsStore.clearPartialText();
      await sessionsStore.fetchMessages(props.sessionId, false, sessionsStore.activeConversationId);
      await sessionsStore.fetchWorkLogs(props.sessionId);
    }

    // Reset auto-send flag on stop/error/completed transitions
    if (terminalStatuses.has(newStatus) && sessionsStore.currentSession?.autoSendPendingPrompt) {
      sessionsStore.updateAutoSendPendingPrompt(props.sessionId, false);
    }

    // If server consumed the pending prompt (auto-send), or this session was
    // just Sent/Started, clear local input. This is the event-driven end
    // condition for the recent-send TTL — when the run ends, we've
    // definitively finished the Send/Start flow, so we drop the marker.
    if (oldStatus === 'running' && newStatus !== 'running') {
      await nextTick();
      const currentSession = sessionsStore.currentSession;
      if (shouldClearInputAfterRun(currentSession, input.value)) {
        input.value = '';
        if (currentSession?.id) {
          sessionsStore.clearRecentSend?.(currentSession.id);
        }
      }
    }
  }
);

// Watch for messages loading on draft sessions and populate textarea.
// Uses `input.value` (the reactive source of truth) rather than peeking at
// the DOM via the textareaRef — the `input` ref is the canonical value.
// Suppresses restore if we just sent a prompt for this session.
watch(
  () => sessionsStore.messages,
  (newMessages) => {
    if (!isDraft.value) return;
    if (input.value && input.value.trim().length > 0) return;
    const recentlySent = sessionsStore.hasRecentSend?.(props.sessionId) ?? false;
    if (recentlySent) return;
    const userMessage = newMessages.find(msg => msg.role === 'user');
    if (userMessage && userMessage.content) {
      input.value = userMessage.content;
    }
  },
  { deep: true, immediate: true }
);

// Message reconciliation watcher
watch(
  () => sessionsStore.activeConversationId,
  async (newConvId, oldConvId) => {
    // Only react if this tab's session is the currently viewed one.
    // When the overlay loads a child session's conversations, it changes
    // activeConversationId — the parent's ConversationTab must not react.
    if (sessionsStore.viewedSessionId && sessionsStore.viewedSessionId !== props.sessionId) return;

    if (newConvId && newConvId !== oldConvId) {
      sessionsStore.clearPartialText();
      await nextTick();
      console.debug(`[CONV] activeConversationId changed to ${newConvId}, refetching messages`);
      await sessionsStore.fetchMessages(props.sessionId, false, newConvId);
    }
  }
);

// Watch for conversation query parameter changes
watch(
  () => route.query.conv,
  async (newConvId, oldConvId) => {
    if (newConvId && newConvId !== oldConvId && newConvId !== sessionsStore.activeConversationId) {
      await sessionsStore.switchConversation(props.sessionId, newConvId);
    }
  }
);

// Form submission handler
function getSubmittedInputValue(textareaRef) {
  if (input.value) return input.value;
  return textareaRef?.value || '';
}

function clearSubmittedInput(textareaRef) {
  input.value = '';
  if (textareaRef && textareaRef.value !== '') {
    textareaRef.value = '';
  }
}

async function handleFormSubmit(options = {}) {
  if (submitBlocked.value) return;

  // Cancel any pending debounced draft save BEFORE Send/Start. Otherwise a
  // debounce scheduled within the last 500 ms could fire after we've
  // cleared the server's pendingPrompt and re-write the old value back —
  // the "ghost prompt" race.
  cancelDraft();

  const textareaRef = inputFormRef.value?.textareaRef;
  const currentValue = getSubmittedInputValue(textareaRef);
  if (sessionsStore.currentSession?.status === 'scheduled') {
    const success = await startScheduledNow(sessionsStore.currentSession, currentValue);
    if (success) {
      clearSubmittedInput(textareaRef);
      attachedFiles.value = [];
      inputFormRef.value?.clearFiles();
    }
  } else if (isDraft.value || isScheduledDraft.value) {
    const sessionModel = selectedModel.value
      || sessionsStore.currentSession?.pendingModel
      || sessionsStore.currentSession?.model;
    const sessionProviderId = selectedProviderId.value
      || sessionsStore.currentSession?.providerId
      || null;
    const success = await handleStart(currentValue, sessionModel, sessionProviderId, options);
    if (success) {
      clearSubmittedInput(textareaRef);
      attachedFiles.value = [];
      inputFormRef.value?.clearFiles();
    }
  } else {
    const success = await handleSend(
      currentValue,
      attachedFiles.value,
      followUpSelection(),
      options
    );
    if (success) {
      clearSubmittedInput(textareaRef);
      attachedFiles.value = [];
      inputFormRef.value?.clearFiles();
    }
  }
}

const handleQuickResponseInsert = createQuickResponseInsert({
  getInput: () => input.value,
  setInput: (value) => { input.value = value; },
  cancelDraft, nextTick, inputFormRef, canSendMessage, savePendingPrompt,
  submit: handleFormSubmit,
});

async function handleApplyTemplate(templateId) {
  const template = templatesStore.getTemplateById(templateId);
  if (!template) return;

  await appendTemplatePrompt(template.prompt);

  await applyTemplateSettings(template);
}

async function appendTemplatePrompt(prompt) {
  const newValue = appendTemplatePromptValue(input.value, prompt);
  if (newValue === null) return;

  input.value = newValue;

  await nextTick();
  if (canSendMessage.value || isDraft.value) {
    savePendingPrompt(newValue);
  }
}

async function applyTemplateSettings(template) {
  try {
    // Batch mode/thinking/effort into a single atomic update so a partial
    // failure can't leave the session in an inconsistent state.
    const fields = buildTemplateSettingsFields(template);
    if (Object.keys(fields).length > 0) {
      await sessionsStore.updateSessionFields(props.sessionId, fields);
    }

    if (template.model) {
      // Never reuse the current selection: a missing key resolves the owning
      // provider from the catalog (or null), so a template model from
      // provider B can't persist bound to provider A.
      const providerId = resolveTemplateProviderId(template, providersStore.providers);
      await applyTemplateModel(template.model, providerId);
    }
  } catch (err) {
    uiStore.error(`Failed to apply template settings: ${err.message}`);
  }
}

async function applyTemplateModel(model, providerId) {
  // Keep the local refs (which drive the ModelSelector UI) in sync, but
  // persist explicitly rather than relying on the persistence watcher, which
  // skips when the model was never initialized. Suppress the watcher so we
  // don't issue a duplicate PATCH for the same change.
  if (model !== selectedModel.value || providerId !== selectedProviderId.value) {
    pauseModelPersist();
    selectedModel.value = model;
    selectedProviderId.value = providerId;
  }
  await sessionsStore.updateSessionModel(props.sessionId, model, providerId);
}

async function handleAutoSendToggle(enabled) {
  const sessionId = props.sessionId;
  try {
    if (enabled && input.value.trim()) {
      await savePendingPrompt(input.value);
    }
    await sessionsStore.updateAutoSendPendingPrompt(sessionId, enabled);
  } catch (err) {
    uiStore.error(`Failed to ${enabled ? 'enable' : 'disable'} auto-send: ${err.message}`);
  }
}

async function handleTemplateChange(templateId) {
  try {
    await sessionsStore.updateNextTemplate(props.sessionId, templateId);
  } catch (err) {
    uiStore.error(err.message);
  }
}

// ── Conversation fork actions (FR-2, FR-4, FR-6, AC-1, AC-3, AC-6) ──────────
const isSessionBusy = computed(() => ['running', 'starting'].includes(sessionsStore.currentSession?.status));

/**
 * FR-2/FR-4: fork from a turn-final message — prompt-free (no modal, no agent
 * dispatch). FR-6/AC-3: after the fork succeeds the composer is empty both
 * locally AND durably — the session's saved pending draft is discarded
 * (cancel → clear inputs → await the server-side clear → synchronize the
 * local store copy, which must not depend on the session:updated socket
 * round-trip). FR-30: the creation toast reflects the fork's mode (native
 * copy vs transcript replay).
 */
async function handleForkMessage(messageId) {
  const activeConversationId = sessionsStore.activeConversationId;
  if (!activeConversationId || isSessionBusy.value) return;
  try {
    const fork = await sessionsStore.branchConversation(props.sessionId, activeConversationId, { messageId });
    cancelDraft();
    input.value = '';
    attachedFiles.value = [];
    inputFormRef.value?.clearFiles?.();
    // Durably discard the saved draft (null PATCH). Never throws; a failure
    // is logged and must not swallow the fork toast.
    try {
      await clearDraft();
    } catch (err) {
      console.error('Failed to clear the saved draft after forking:', err);
    }
    if (sessionsStore.currentSession?.id === props.sessionId) {
      sessionsStore.currentSession.pendingPrompt = null;
    }
    uiStore.success(fork?.forkMode === 'replay' ? REPLAY_FORK_TOAST : NATIVE_FORK_TOAST);
  } catch (err) {
    uiStore.error(err.message);
  }
}

async function handleSwitchFork(conversationId) {
  try {
    await sessionsStore.switchConversation(props.sessionId, conversationId);
  } catch (err) {
    uiStore.error(err.message);
  }
}

function closeScheduleModal() {
  showScheduleModal.value = false;
}

function handleSlashCommandInsert({ text }) {
  const existing = input.value.trim();
  if (existing) {
    input.value = `${text  } ${  existing}`;
  } else {
    input.value = `${text  } `;
  }

  // Focus + caret placement are legitimate imperative operations (there is
  // no reactive equivalent). The textarea VALUE is driven by the reactive
  // `input` ref — no imperative DOM write. We persist the new value by
  // calling `savePendingPrompt` directly (mirroring `handleQuickResponseInsert`),
  // avoiding the synthetic 'input' event indirection.
  nextTick(() => {
    const textareaRef = inputFormRef.value?.textareaRef;
    if (textareaRef) {
      textareaRef.focus();
      textareaRef.selectionStart = textareaRef.selectionEnd = input.value.length;
    }
    if (canSendMessage.value && input.value.trim()) {
      savePendingPrompt(input.value);
    }
  });
}

// Expose flushDraft so parent components (e.g. SessionChatOverlay) can
// force-save pending drafts before switching sessions.
defineExpose({ flushDraft });
</script>

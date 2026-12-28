<template>
  <div
    ref="messagesContainer"
    class="messages"
  >
    <!-- Hide messages for draft and scheduled sessions (only show in input field) -->
    <template v-if="!isDraft && !isScheduledDraft">
      <!-- FR-28: persistent replay thread notice (stays for the fork's life). -->
      <div
        v-if="showReplayNotice"
        class="replay-context-notice"
        data-testid="replay-context-notice"
      >
        {{ REPLAY_FORK_NOTICE }}
      </div>
      <template
        v-for="entry in timeline"
        :key="entry.key"
      >
        <MessageItem
          v-if="entry.kind === 'message'"
          :message="entry.message"
          :work-logs="getWorkLogsForMessage(entry.message.id)"
          :can-fork="!isSessionBusy && forkableIds.has(entry.message.id)"
          :forked-conversations="forksByMessageId.get(entry.message.id) || []"
          :disable-switch="isSessionBusy"
          @fork="emit('fork', $event)"
          @switch-fork="emit('switch-fork', $event)"
        />
        <div
          v-else
          class="failover-marker"
          data-testid="tier-failover-marker"
        >
          <span class="failover-marker__route">Switched from {{ failoverFrom(entry.failover) }} to {{ failoverTo(entry.failover) }}</span>
          <span class="failover-marker__reason">{{ failoverReason(entry.failover) }}</span>
        </div>
      </template>
    </template>

    <!-- Streaming partial message -->
    <StreamingMessage
      v-if="!isDraft && partialText"
      :content="partialText"
    />
  </div>

  <!-- Token cost panel - aligned with scroll-to-claude-btn -->
  <div class="conversation-controls-row">
    <TokenCostPanel :session-id="sessionId" />

    <div class="conversation-scroll-actions">
      <!-- Scroll-to-bottom button - shows when user has scrolled away from bottom -->
      <button
        v-if="!isNearBottom"
        class="conversation-scroll-btn scroll-to-bottom-btn"
        title="Scroll to the send button"
        aria-label="Scroll to the send button"
        data-testid="scroll-to-bottom-btn"
        @click="forceScrollToSendButton"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      <!-- Jump to Claude's turn button - shows when at bottom and it's user's turn -->
      <button
        v-if="hasAssistantMessages && isUsersTurn"
        class="conversation-scroll-btn scroll-to-claude-btn"
        title="Jump to the agent's response"
        aria-label="Scroll to the agent's latest response"
        @click="scrollToClaudesTurn"
      >
        💬
      </button>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onUnmounted } from 'vue';
import { WS_MESSAGE_TYPES } from '@circuschief/shared';
import { api } from '../composables/useApi.js';
import { useInjectedSessionsStore } from '../composables/useOverlayStore.js';
import { useMessageScroll } from '../composables/useMessageScroll.js';
import { useWebSocket } from '../composables/useWebSocket.js';
import { getForkableMessageIds, groupForksByMessageId, REPLAY_FORK_NOTICE } from '../utils/conversationForkHelpers.js';
import MessageItem from './MessageItem.vue';
import StreamingMessage from './StreamingMessage.vue';
import TokenCostPanel from './TokenCostPanel.vue';

const props = defineProps({
  sessionId: { type: String, required: true },
  isDraft: { type: Boolean, default: false },
  isScheduledDraft: { type: Boolean, default: false },
  sessionStatus: { type: String, default: null },
  scrollContainerRef: { type: Object, default: null },
  stickyHeaderRef: { type: Object, default: null },
});

const emit = defineEmits(['fork', 'switch-fork']);

const sessionsStore = useInjectedSessionsStore();

// Derived data from store
const messages = computed(() => sessionsStore.messages);
const partialText = computed(() => sessionsStore.partialText);

// ── Conversation fork wiring (FR-1, FR-16, FR-21, FR-28) ────────────────────
const activeConversation = computed(() =>
  (sessionsStore.conversations ?? []).find((c) => c.id === sessionsStore.activeConversationId) ?? null);
const isSessionBusy = computed(() => props.sessionStatus === 'running' || props.sessionStatus === 'starting');
const forkableIds = computed(() => getForkableMessageIds(messages.value));
const forksByMessageId = computed(() => groupForksByMessageId(sessionsStore.conversations));
const showReplayNotice = computed(() =>
  !props.isDraft && !props.isScheduledDraft && activeConversation.value?.forkMode === 'replay');

// ── Inline tier-failover markers (FRD G4) ─────────────────────────────────────
// Persisted `tierFailover` agent-call entries are interleaved chronologically
// with messages so each automatic switch reads as a system timeline entry at
// the point it happened. Live TIER_FAILOVER events reload the list without a
// page refresh. There is no session-header badge.
const failovers = ref([]);
let failoverRequestVersion = 0;
const { on, off } = useWebSocket();

async function loadFailovers() {
  const version = ++failoverRequestVersion;
  if (!props.sessionId) {
    failovers.value = [];
    return;
  }
  try {
    const calls = await api.getSessionAgentCalls(props.sessionId, { callType: 'tierFailover', limit: 100 });
    if (version !== failoverRequestVersion) return;
    failovers.value = (calls ?? []).filter((call) => call.callType === 'tierFailover');
  } catch {
    // Failover markers supplement the timeline; a failing log read must not
    // hide the conversation.
    if (version !== failoverRequestVersion) return;
    failovers.value = [];
  }
}

watch(() => props.sessionId, loadFailovers, { immediate: true });

function handleTierFailover(message) {
  if (message?.sessionId === props.sessionId) loadFailovers();
}

on(WS_MESSAGE_TYPES.TIER_FAILOVER, handleTierFailover);
onUnmounted(() => off(WS_MESSAGE_TYPES.TIER_FAILOVER, handleTierFailover));

function failoverFrom(failover) {
  return failover.metadata?.fromModel || failover.model || 'previous model';
}

function failoverTo(failover) {
  return failover.metadata?.toModel || 'next model';
}

function failoverReason(failover) {
  return failover.metadata?.reason || failover.errorMessage || 'No failure reason recorded';
}

const timeline = computed(() => {
  const messageEntries = messages.value.map((message) => ({
    kind: 'message',
    key: `message-${message.id}`,
    sort: message.timestamp ?? 0,
    message,
  }));
  const markerEntries = failovers.value.map((failover) => ({
    kind: 'failover',
    key: `failover-${failover.id}`,
    sort: failover.startedAt ?? failover.createdAt ?? 0,
    failover,
  }));
  return [...messageEntries, ...markerEntries].sort((a, b) => a.sort - b.sort);
});

// Scroll management composable
const { messagesContainer, isNearBottom, scrollToBottom, scrollToSendButton, scrollToClaudesTurn } = useMessageScroll({
  messages,
  partialText,
  activeConversationId: computed(() => sessionsStore.activeConversationId),
  scrollContainer: computed(() => props.scrollContainerRef),
  stickyHeaderRef: computed(() => props.stickyHeaderRef),
});

const isUsersTurn = computed(() => props.sessionStatus === 'waiting' || props.sessionStatus === 'stopped' || props.sessionStatus === 'error');

const hasAssistantMessages = computed(() => sessionsStore.messages.some(msg => msg.role === 'assistant'));

/**
 * Named wrapper around scrollToSendButton(force=true). Avoids a bare boolean at
 * the click-handler call site and gives the intent a searchable name.
 */
function forceScrollToSendButton() {
  scrollToSendButton(true);
}

function getWorkLogsForMessage(messageId) {
  return sessionsStore.getWorkLogsForMessage(messageId);
}

// Expose scroll helpers so parent components can choose the appropriate target.
defineExpose({ scrollToBottom, scrollToSendButton, scrollToClaudesTurn });
</script>

<style scoped>
.messages {
  padding: 0.25rem 0;
  position: relative;
  max-width: 100%;
  min-width: 0;
  max-height: 65vh;
  overflow-x: hidden;
  overflow-y: auto;
  scroll-behavior: smooth;
}

/* FR-28: persistent replay thread notice above the timeline. */
.replay-context-notice {
  margin: 0.25rem 0 0.5rem;
  padding: 0.375rem 0.625rem;
  border: 1px solid rgba(251, 191, 36, 0.45);
  border-radius: 8px;
  background: rgba(251, 191, 36, 0.1);
  color: rgb(251 191 36);
  font-size: 0.8125rem;
}

/* Inline tier-failover timeline marker (FRD G4): a system entry interleaved
   chronologically with messages at the point the automatic switch happened. */
.failover-marker {
  margin: 0.5rem 0;
  padding: 0.5rem 0.75rem;
  border: 1px solid rgba(245, 158, 11, 0.45);
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.1);
  display: grid;
  gap: 0.15rem;
}

.failover-marker__route {
  font-size: 0.9rem;
  font-weight: 600;
}

.failover-marker__reason {
  font-size: 0.85rem;
  color: var(--color-text-soft, #a3a3a3);
  overflow-wrap: anywhere;
}

.conversation-controls-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.25rem 0;
  position: relative;
  min-height: 32px;
}

.conversation-scroll-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

/* Shared base for the two scroll-action buttons. Visual variations live on the
   specific classes below. */
.conversation-scroll-btn {
  padding: 0.5rem 0.75rem;
  background: rgba(31, 41, 55, 0.85);
  border: 1px solid rgba(75, 85, 99, 0.5);
  border-radius: 6px;
  color: rgba(156, 163, 175, 0.9);
  cursor: pointer;
  transition: all 0.15s ease;
  backdrop-filter: blur(4px);
  box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  line-height: 1;
}

.conversation-scroll-btn:hover {
  background: rgba(55, 65, 81, 0.95);
  color: rgba(209, 213, 219, 1);
}

.conversation-scroll-btn:active {
  transform: scale(0.95);
}

/* scroll-to-bottom-btn uses only the shared base. */

/* scroll-to-claude-btn overlays emoji-specific typography on top of the base. */
.scroll-to-claude-btn {
  font-size: 1rem;
  white-space: nowrap;
  font-weight: 500;
}

/* Responsive messages container height */
@media (min-width: 1200px) {
  .messages {
    max-height: 70vh;
  }
}

@media (max-height: 700px) {
  .messages {
    max-height: 50vh;
  }
}

@media (max-height: 500px) {
  .messages {
    max-height: 40vh;
  }
}

/* Mobile adjustments — preserve the 44×44 tap target so both buttons
   remain tappable on small/phone-sized viewports. */
@media (max-width: 600px) {
  .conversation-scroll-btn {
    padding: 0.5rem 0.75rem;
    min-width: 44px;
    min-height: 44px;
  }
}
</style>

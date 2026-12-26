<template>
  <div
    :class="['message', `message-${message.role}`]"
    :data-message-id="message.id"
    :data-testid="`message-${message.role}`"
  >
    <div class="message-header">
      <span class="message-role">{{ message.role }}</span>
      <!-- Show model for assistant messages -->
      <span
        v-if="message.role === 'assistant' && message.model"
        class="message-model"
      >
        {{ formatModelName(message.model) }}
      </span>

      <!-- FR-16/FR-18: always-visible branch-point switch icons. One button per
           fork for <=3 forks, a ⑂ n badge with a popover above that. -->
      <span
        v-if="forkedConversations.length > 0"
        class="message-branch-switches"
      >
        <template v-if="forkedConversations.length <= 3">
          <button
            v-for="fork in forkedConversations"
            :key="fork.conversation.id"
            class="branch-switch-btn"
            data-testid="branch-switch-btn"
            :title="fork.name"
            :aria-label="fork.name"
            :disabled="disableSwitch"
            @click="emit('switch-fork', fork.conversation.id)"
          >⑂</button>
        </template>
        <span
          v-else
          class="branch-switch-overflow"
        >
          <button
            ref="overflowButton"
            class="branch-switch-btn branch-overflow-btn"
            data-testid="branch-switch-overflow-btn"
            :title="`${forkedConversations.length} forks branch from this message`"
            :aria-label="`Show ${forkedConversations.length} forks branching from this message`"
            :aria-expanded="popoverOpen ? 'true' : 'false'"
            :disabled="disableSwitch"
            @click.stop="togglePopover"
          >⑂ {{ forkedConversations.length }}</button>
          <Teleport to="body">
            <div
              v-if="popoverOpen"
              ref="popover"
              :style="popoverStyle"
              class="branch-switch-popover"
              data-testid="branch-switch-popover"
              role="menu"
              @click.stop
            >
              <button
                v-for="fork in forkedConversations"
                :key="fork.conversation.id"
                class="branch-switch-popover-item"
                role="menuitem"
                @click="switchFromPopover(fork)"
              >{{ fork.name }}</button>
            </div>
          </Teleport>
        </span>
      </span>

      <span class="message-timestamp">
        <span
          v-if="isBeforeToday(message.timestamp)"
          class="message-date"
        >
          {{ formatMessageDate(message.timestamp) }}
        </span>
        <span class="message-time">{{ formatTime(message.timestamp) }}</span>
      </span>

      <!-- FR-1/AC-1: turn-final fork control, revealed on hover/focus. -->
      <button
        v-if="canFork"
        class="fork-message-btn"
        data-testid="fork-message-btn"
        title="Fork conversation from here"
        aria-label="Fork conversation from here"
        @click="emit('fork', message.id)"
      >
        ⑂
      </button>
    </div>
    <div class="message-content">
      <MarkdownViewer
        v-if="message.role === 'assistant'"
        :content="message.content"
      />
      <template v-else>
        {{ message.content }}
      </template>
    </div>
    <!-- Attachments display for user messages -->
    <div
      v-if="message.attachments?.length"
      class="message-attachments"
    >
      <div
        v-for="att in message.attachments"
        :key="att.id"
        class="attachment-chip"
      >
        <span class="attachment-icon">{{ getAttachmentIcon(att.mimeType) }}</span>
        <span class="attachment-name">{{ att.filename }}</span>
        <span class="attachment-size">({{ formatFileSize(att.size) }})</span>
      </div>
    </div>
    <div
      v-if="message.toolUse?.length"
      class="message-tools"
    >
      <details
        v-for="(tool, idx) in message.toolUse"
        :key="idx"
      >
        <summary>Tool: {{ tool.name }}</summary>
        <pre>{{ JSON.stringify(tool.input, null, 2) }}</pre>
      </details>
    </div>
    <!-- Work Log Panel for assistant messages (collapsed by default) -->
    <WorkLogPanel
      v-if="message.role === 'assistant'"
      :work-logs="workLogs"
    />
  </div>
</template>

<script setup>
import { ref, nextTick, onUnmounted } from 'vue';
import { placeNearAnchor } from '../utils/floatingPosition.js';
import { useMessageFormatting } from '../composables/useMessageFormatting.js';
import MarkdownViewer from './MarkdownViewer.vue';
import WorkLogPanel from './WorkLogPanel.vue';

const props = defineProps({
  message: { type: Object, required: true },
  workLogs: { type: Array, default: () => [] },
  canFork: { type: Boolean, default: false },
  forkedConversations: { type: Array, default: () => [] },
  disableSwitch: { type: Boolean, default: false },
});

const emit = defineEmits(['fork', 'switch-fork']);

const {
  formatTime,
  formatMessageDate,
  isBeforeToday,
  formatModelName,
  formatFileSize,
  getAttachmentIcon,
} = useMessageFormatting();

// ── Branch-point overflow popover (FR-18) ───────────────────────────────────
const popoverOpen = ref(false);
const popover = ref(null);
const overflowButton = ref(null);
const popoverStyle = ref({ position: 'fixed' });

function positionPopover() {
  if (!popoverOpen.value || !overflowButton.value || !popover.value) return;
  popoverStyle.value = {
    position: 'fixed',
    ...placeNearAnchor(
      overflowButton.value.getBoundingClientRect(),
      popover.value.getBoundingClientRect(),
      { width: window.innerWidth, height: window.innerHeight },
      { prefer: 'above' },
    ),
  };
}

function onDocumentClick(event) {
  if (overflowButton.value?.contains?.(event.target)) return;
  closePopover();
}

function onDocumentKeydown(event) {
  if (event.key === 'Escape') closePopover();
}

async function togglePopover() {
  popoverOpen.value = !popoverOpen.value;
  if (popoverOpen.value) {
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);
    document.addEventListener('scroll', positionPopover, true);
    window.addEventListener('resize', positionPopover);
    await nextTick();
    positionPopover();
  } else {
    removePopoverListeners();
  }
}

function switchFromPopover(fork) {
  closePopover();
  emit('switch-fork', fork.conversation.id);
}

function closePopover() {
  popoverOpen.value = false;
  removePopoverListeners();
}

function removePopoverListeners() {
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onDocumentKeydown);
  document.removeEventListener('scroll', positionPopover, true);
  window.removeEventListener('resize', positionPopover);
}

onUnmounted(removePopoverListeners);
</script>

<style scoped>
.message {
  padding: 1rem;
  margin-bottom: 1rem;
  border-radius: var(--border-radius);
  background-color: var(--color-background-soft);
  border: 1px solid var(--color-border);
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}

.message-user {
  background-color: rgba(88, 166, 255, 0.1);
  border-color: rgba(88, 166, 255, 0.3);
}

.message-assistant {
  background-color: var(--color-background-soft);
}

.message-system {
  background-color: rgba(139, 148, 158, 0.1);
  border-color: rgba(139, 148, 158, 0.3);
}

.message-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
  min-width: 0;
}

.message-role {
  font-weight: 600;
  font-size: 0.875rem;
  text-transform: capitalize;
}

.message-timestamp {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  margin-left: auto;
  line-height: 1.2;
}

.message-date,
.message-time {
  font-size: 0.75rem;
  color: var(--color-text-soft);
}

.message-model {
  font-size: 0.75rem;
  color: var(--color-text-soft);
  padding: 0.125rem 0.375rem;
  background: var(--color-background-mute);
  border-radius: 0.25rem;
  font-family: ui-monospace, monospace;
}

/* FR-16/FR-18: always-visible branch-point switch icons. */
.message-branch-switches {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
}

.branch-switch-btn {
  padding: 0 0.375rem;
  border: 1px solid var(--color-border);
  border-radius: 9999px;
  background: var(--color-background-mute);
  color: var(--color-text-soft);
  font-size: 0.6875rem;
  line-height: 1.4;
  cursor: pointer;
}

.branch-switch-btn:hover:not(:disabled) {
  color: rgb(34 211 238);
  border-color: rgb(34 211 238);
}

.branch-switch-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.branch-overflow-btn {
  white-space: nowrap;
}

.branch-switch-overflow {
  position: relative;
  display: inline-flex;
}

.branch-switch-popover {
  position: fixed;
  z-index: 1210;
  display: flex;
  flex-direction: column;
  min-width: 10rem;
  border: 1px solid var(--color-border);
  border-radius: 0.375rem;
  background: rgb(31 41 55);
  box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.35);
}

.branch-switch-popover-item {
  padding: 0.375rem 0.625rem;
  background: transparent;
  border: 0;
  color: rgb(209 213 219);
  font-size: 0.75rem;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}

.branch-switch-popover-item:hover {
  background: rgb(55 65 81);
  color: rgb(243 244 246);
}

/* FR-1/AC-1: the fork control sits next to the timestamp and is revealed on
   message hover or keyboard focus. */
.fork-message-btn {
  padding: 0 0.375rem;
  border: 1px solid var(--color-border);
  border-radius: 9999px;
  background: transparent;
  color: var(--color-text-soft);
  font-size: 0.6875rem;
  line-height: 1.4;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.message:hover .fork-message-btn,
.fork-message-btn:focus-visible {
  opacity: 1;
}

.fork-message-btn:hover {
  color: rgb(34 211 238);
  border-color: rgb(34 211 238);
}

.message-content {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: hidden;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: normal;
}

/* Override pre-wrap for rendered markdown to prevent double line breaks */
.message-content :deep(.markdown-viewer) {
  white-space: normal;
}

.message-tools {
  margin-top: 0.75rem;
}

.message-tools details {
  margin-top: 0.5rem;
}

.message-tools summary {
  cursor: pointer;
  font-size: 0.875rem;
  color: var(--color-text-soft);
}

.message-tools pre {
  margin-top: 0.5rem;
  font-size: 0.75rem;
}

.message-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.75rem;
  padding-top: 0.5rem;
  border-top: 1px dashed var(--color-border);
}

.attachment-chip {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem 0.5rem;
  background: var(--color-background);
  border: 1px solid var(--color-border);
  border-radius: 0.375rem;
  font-size: 0.75rem;
}

.attachment-icon {
  font-size: 0.875rem;
}

.attachment-name {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text);
}

.attachment-size {
  color: var(--color-text-soft);
  font-size: 0.625rem;
}
</style>

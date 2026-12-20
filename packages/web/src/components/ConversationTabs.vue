<template>
  <div
    v-if="conversations.length >= 2"
    class="conversation-tabs"
    data-testid="conversation-tabs"
    role="tablist"
    aria-label="Conversations"
  >
    <div class="conversation-tab-strip">
      <button
        v-for="(conversation, index) in conversations"
        :key="conversation.id"
        :ref="(el) => setTabRef(conversation.id, el)"
        role="tab"
        :aria-selected="conversation.id === activeConversationId"
        :disabled="isSessionBusy"
        data-testid="conversation-tab"
        class="conversation-tab-pill"
        :class="{ 'is-active': conversation.id === activeConversationId }"
        :title="tabTitle(conversation, index)"
        @click="selectConversation(conversation)"
      >
        <span class="conversation-tab-label">{{ labelFor(conversation, index) }}</span>
        <span
          v-if="conversation.parentConversationId"
          class="conversation-tab-glyph"
          data-testid="conversation-tab-branch-icon"
          title="Forked from another conversation"
          aria-hidden="true"
        >⑂</span>
        <span
          v-if="conversation.forkMode === 'replay'"
          class="conversation-tab-glyph is-replay"
          data-testid="conversation-tab-replay-icon"
          :title="getReplayTooltip(conversation)"
          aria-hidden="true"
        >↺</span>
        <span
          :ref="(el) => setMenuBtnRef(conversation.id, el)"
          data-testid="conversation-tab-menu-btn"
          class="conversation-tab-menu-btn"
          role="button"
          tabindex="-1"
          :aria-disabled="isSessionBusy"
          aria-label="Conversation actions"
          @click.stop="toggleMenu(conversation, $event)"
        >⋯</span>

        <input
          v-if="editingId === conversation.id"
          ref="renameInput"
          v-model="editingName"
          data-testid="conversation-tab-rename-input"
          class="conversation-tab-rename-input"
          :aria-label="`Rename ${labelFor(conversation, index)}`"
          @click.stop
          @keyup.enter="commitRename(conversation)"
          @keyup.esc="cancelRename"
          @blur="commitRename(conversation)"
        >

        <Teleport to="body">
          <!-- FR-12/FR-15/AC-7: the menu lives OUTSIDE the overflow-x tab strip
               (a scrollport clips absolutely-positioned descendants no matter
               their z-index), pinned to the ⋯ trigger with position: fixed. -->
          <div
            v-if="menuId === conversation.id && !isSessionBusy"
            :ref="setMenuEl"
            :style="menuStyle"
            class="conversation-tab-menu"
            role="menu"
            data-testid="conversation-tab-menu"
            @click.stop
          >
            <button
              role="menuitem"
              class="conversation-tab-menu-item"
              @click.stop="startRename(conversation)"
            >
              Rename
            </button>
            <button
              role="menuitem"
              class="conversation-tab-menu-item is-danger"
              :disabled="conversations.length <= 1"
              @click.stop="removeConversation(conversation)"
            >
              Delete
            </button>
          </div>
        </Teleport>
      </button>
    </div>
    <button
      class="conversation-tab-new"
      data-testid="conversation-tab-new-btn"
      :disabled="isSessionBusy"
      :aria-label="'New conversation'"
      :title="'New conversation'"
      @click="createConversation"
    >
      +
    </button>
  </div>
</template>

<script setup>
import { computed, ref, nextTick, onUnmounted, watch } from 'vue';
import { useInjectedSessionsStore } from '../composables/useOverlayStore.js';
import { useUiStore } from '../stores/ui.js';
import { getConversationTabLabel, getReplayTooltip } from '../utils/conversationForkHelpers.js';

const props = defineProps({
  sessionId: { type: String, required: true },
});

const sessionsStore = useInjectedSessionsStore();
const uiStore = useUiStore();

const conversations = computed(() => sessionsStore.conversations ?? []);
const activeConversationId = computed(() => sessionsStore.activeConversationId);
const isSessionBusy = computed(() => ['running', 'starting'].includes(sessionsStore.currentSession?.status));

// ── Menu + inline rename state ──────────────────────────────────────────────
const menuId = ref(null);
const editingId = ref(null);
const editingName = ref('');
const renameInput = ref(null);
const tabRefs = new Map();
const menuBtnRefs = new Map();

// The menu is teleported to <body> (outside the strip's scrollport) and
// pinned to the ⋯ trigger with fixed coordinates.
const MENU_VIEWPORT_MARGIN = 4;
const menuStyle = ref({});
let menuEl = null;

function setTabRef(id, el) { tabRefs.set(id, el); }
function setMenuBtnRef(id, el) { menuBtnRefs.set(id, el); }
function setMenuEl(el) { menuEl = el; }

/**
 * Fixed coordinates for the teleported menu: just below the ⋯ trigger,
 * flipped above it when there is no room below (and room above), and
 * right-clamped inside the viewport with a small margin. Mirrors the
 * anchoring approach of ActionMenu.vue.
 */
function positionMenuBelow(anchorRect, menuElement, viewport) {
  const style = {
    top: `${anchorRect.bottom + MENU_VIEWPORT_MARGIN}px`,
    left: `${anchorRect.left}px`,
  };
  const menuRect = menuElement.getBoundingClientRect();
  const spaceBelow = viewport.height - anchorRect.bottom;
  if (menuRect.height >= spaceBelow - MENU_VIEWPORT_MARGIN
      && anchorRect.top > menuRect.height + MENU_VIEWPORT_MARGIN) {
    style.top = `${Math.max(MENU_VIEWPORT_MARGIN, anchorRect.top - menuRect.height - MENU_VIEWPORT_MARGIN)}px`;
  }
  const maxLeft = viewport.width - menuRect.width - MENU_VIEWPORT_MARGIN;
  if (anchorRect.left > maxLeft) {
    style.left = `${Math.max(MENU_VIEWPORT_MARGIN, maxLeft)}px`;
  }
  return style;
}

function positionMenu() {
  if (menuId.value === null) return;
  const anchor = menuBtnRefs.get(menuId.value);
  if (!anchor?.getBoundingClientRect || !menuEl) return;
  menuStyle.value = positionMenuBelow(
    anchor.getBoundingClientRect(),
    menuEl,
    { width: window.innerWidth, height: window.innerHeight },
  );
}

function addMenuPositionListeners() {
  // Capture phase: scroll events do not bubble, so the tab strip's own
  // horizontal scroll must be caught on the way down. Window-level listeners
  // cover viewport scrolls and resizes.
  document.addEventListener('scroll', positionMenu, true);
  window.addEventListener('scroll', positionMenu);
  window.addEventListener('resize', positionMenu);
}

function removeMenuPositionListeners() {
  document.removeEventListener('scroll', positionMenu, true);
  window.removeEventListener('scroll', positionMenu);
  window.removeEventListener('resize', positionMenu);
}

// All open/close listener management lives here, shared by toggleMenu,
// closeMenu, startRename and onUnmounted.
watch(menuId, async (id) => {
  if (id === null) {
    document.removeEventListener('click', onDocumentClick);
    document.removeEventListener('keydown', onDocumentKeydown);
    removeMenuPositionListeners();
    return;
  }
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onDocumentKeydown);
  addMenuPositionListeners();
  await nextTick();
  positionMenu();
});

function onDocumentClick(event) {
  const menuAnchor = menuBtnRefs.get(menuId.value);
  if (menuAnchor?.contains?.(event.target)) return;
  // The menu is teleported outside this component's tree — ignore clicks
  // inside it so a menu click can never trigger a stray rename commit.
  if (menuEl?.contains?.(event.target)) return;
  closeMenu();
  if (editingId.value !== null) commitRenameById(editingId.value);
}

function onDocumentKeydown(event) {
  if (event.key !== 'Escape') return;
  closeMenu();
  if (editingId.value !== null) cancelRename();
}

function toggleMenu(conversation, event) {
  if (isSessionBusy.value) return;
  if (editingId.value !== null) commitRenameById(editingId.value);
  menuId.value = menuId.value === conversation.id ? null : conversation.id;
  if (menuId.value === null) {
    event?.currentTarget?.focus?.();
  }
}

function closeMenu() {
  menuId.value = null;
}

// ── Actions ─────────────────────────────────────────────────────────────────
async function selectConversation(conversation) {
  if (isSessionBusy.value) return;
  if (conversation.id === activeConversationId.value) return;
  if (editingId.value !== null) commitRenameById(editingId.value);
  closeMenu();
  try {
    await sessionsStore.switchConversation(props.sessionId, conversation.id);
  } catch (error) {
    uiStore.error(error.message);
  }
}

async function createConversation() {
  if (isSessionBusy.value) return;
  try {
    await sessionsStore.createConversation(props.sessionId);
  } catch (error) {
    uiStore.error(error.message);
  }
}

async function startRename(conversation) {
  menuId.value = null; // the menuId watch removes the document listeners
  editingId.value = conversation.id;
  editingName.value = conversation.name ?? '';
  await nextTick();
  renameInput.value?.[0]?.focus?.();
  renameInput.value?.[0]?.select?.();
}

function cancelRename() {
  editingId.value = null;
  editingName.value = '';
}

function commitRename(conversation) {
  if (editingId.value !== conversation.id) return;
  commitRenameById(conversation.id);
}

function commitRenameById(conversationId) {
  if (editingId.value === null) return;
  const trimmed = editingName.value.trim();
  const conversation = conversations.value.find((c) => c.id === conversationId);
  const current = conversation?.name ?? null;
  const next = trimmed || null;
  editingId.value = null;
  editingName.value = '';
  if (conversation && next !== current) {
    sessionsStore.renameConversation(props.sessionId, conversationId, next)
      .then(() => uiStore.success('Conversation renamed.'))
      .catch((error) => uiStore.error(error.message));
  }
}

async function removeConversation(conversation) {
  closeMenu();
  if (conversations.value.length <= 1) return;
  const label = conversations.value.indexOf(conversation) >= 0
    ? getConversationTabLabel(conversation, conversations.value.indexOf(conversation), conversations.value)
    : 'this conversation';
  if (!window.confirm(`Delete conversation "${label}"? Its messages will be removed.`)) return;
  try {
    await sessionsStore.deleteConversation(props.sessionId, conversation.id);
    uiStore.success('Conversation deleted.');
  } catch (error) {
    uiStore.error(error.message);
  }
}

// ── Display helpers ─────────────────────────────────────────────────────────
function labelFor(conversation, index) {
  return getConversationTabLabel(conversation, index, conversations.value);
}

function tabTitle(conversation, index) {
  if (conversation.forkMode === 'replay') return `${labelFor(conversation, index)} — ${getReplayTooltip(conversation)}`;
  return labelFor(conversation, index);
}

onUnmounted(() => {
  closeMenu();
  removeMenuPositionListeners();
});
</script>

<style scoped>
.conversation-tabs {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.375rem 0.75rem;
  border-bottom: 1px solid rgb(31 41 55);
  background: rgb(17 24 39);
}

.conversation-tab-strip {
  display: flex;
  flex-wrap: nowrap;
  overflow-x: auto;
  gap: 0.375rem;
  min-width: 0;
  scrollbar-width: thin;
}

.conversation-tab-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  max-width: 16rem;
  padding: 0.25rem 0.5rem;
  border: 1px solid rgb(55 65 81);
  border-radius: 9999px;
  background: rgb(31 41 55);
  color: rgb(156 163 175);
  font-size: 0.75rem;
  white-space: nowrap;
  cursor: pointer;
}

.conversation-tab-pill:hover:not(:disabled) {
  color: rgb(229 231 235);
  border-color: rgb(75 85 99);
}

.conversation-tab-pill.is-active {
  color: rgb(34 211 238);
  border-color: rgb(34 211 238);
  background: rgb(17 24 39);
}

.conversation-tab-pill:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.conversation-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.conversation-tab-glyph {
  color: rgb(156 163 175);
  font-size: 0.6875rem;
  line-height: 1;
}

.conversation-tab-glyph.is-replay {
  color: rgb(251 191 36);
}

.conversation-tab-menu-btn {
  margin-left: 0.125rem;
  padding: 0 0.125rem;
  color: rgb(156 163 175);
  font-size: 0.75rem;
  cursor: pointer;
}

.conversation-tab-menu-btn[aria-disabled='true'] {
  opacity: 0.5;
  cursor: not-allowed;
}

.conversation-tab-menu {
  /* Fixed + inline coordinates from the ⋯ trigger (see positionMenuBelow):
     the menu is teleported to body, so scrollport-relative offsets would
     anchor it to nothing. The z-index must clear the session chat overlay's
     full-screen backdrop (SessionChatOverlay, z-index 1200) — the tabs also
     render inside that overlay on mobile — while staying below modals
     (1250) and toasts (1300). */
  position: fixed;
  z-index: 1210;
  display: flex;
  flex-direction: column;
  min-width: 8rem;
  border: 1px solid rgb(55 65 81);
  border-radius: 0.375rem;
  background: rgb(31 41 55);
  box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.35);
}

.conversation-tab-menu-item {
  padding: 0.375rem 0.625rem;
  background: transparent;
  color: rgb(209 213 219);
  font-size: 0.75rem;
  text-align: left;
  cursor: pointer;
}

.conversation-tab-menu-item:hover:not(:disabled) {
  background: rgb(55 65 81);
  color: rgb(243 244 246);
}

.conversation-tab-menu-item.is-danger {
  color: rgb(248 113 113);
}

.conversation-tab-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.conversation-tab-rename-input {
  width: 8rem;
  margin-left: 0.25rem;
  padding: 0.125rem 0.25rem;
  border: 1px solid rgb(34 211 238);
  border-radius: 0.25rem;
  background: rgb(17 24 39);
  color: rgb(243 244 246);
  font-size: 0.75rem;
}

.conversation-tab-new {
  flex-shrink: 0;
  width: 1.375rem;
  height: 1.375rem;
  border: 1px dashed rgb(75 85 99);
  border-radius: 9999px;
  background: transparent;
  color: rgb(156 163 175);
  font-size: 0.8125rem;
  line-height: 1;
  cursor: pointer;
}

.conversation-tab-new:hover:not(:disabled) {
  color: rgb(34 211 238);
  border-color: rgb(34 211 238);
}

.conversation-tab-new:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>

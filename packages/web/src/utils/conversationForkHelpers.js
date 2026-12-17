// FR-28/FR-30 copy: fork tooltips, replay notices, and creation toasts.
export const REPLAY_FORK_TOOLTIP_BASE = "Continues from a conversation transcript — the agent doesn't have the original tool history.";
export const REPLAY_FORK_NOTICE = 'Earlier context was reconstructed from the conversation transcript.';
export const NATIVE_FORK_TOAST = 'Fork created.';
export const REPLAY_FORK_TOAST = 'Fork created — the agent continues from a transcript.';

/**
 * FR-1/AC-1: the ids of messages a fork may branch from — exactly the final
 * assistant message of each turn. System messages never end a turn: the scan
 * to the next non-system message skips over them.
 * @param {Array<{id: string, role: string}>} messages
 * @returns {Set<string>} Turn-final assistant message ids
 */
export function getForkableMessageIds(messages) {
  const forkable = new Set();
  let lastAssistantId = null;
  for (const msg of messages ?? []) {
    if (msg.role === 'system') continue;
    if (msg.role === 'assistant') {
      lastAssistantId = msg.id;
      continue;
    }
    // A user message closes the current turn.
    if (lastAssistantId !== null) forkable.add(lastAssistantId);
    lastAssistantId = null;
  }
  if (lastAssistantId !== null) forkable.add(lastAssistantId);
  return forkable;
}

function ordinalSuffix(index) {
  const n = index + 1;
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return 'th';
  switch (n % 10) {
    case 1: return 'st';
    case 2: return 'nd';
    case 3: return 'rd';
    default: return 'th';
  }
}

/**
 * FR-11: tab display name. Explicit names win; the unnamed original root
 * conversation reads "Main"; other unnamed conversations fall back to
 * "<n>th conversation" ordinals based on list position.
 * @param {Object} conversation
 * @param {number} index - Position in the conversations list
 * @param {Array<Object>} conversations - Full ordered list
 */
export function getConversationTabLabel(conversation, index, conversations) {
  if (conversation?.name) return conversation.name;
  const list = conversations ?? [];
  const rootIndex = list.findIndex((entry) => !entry.parentConversationId);
  if (index === (rootIndex === -1 ? 0 : rootIndex)) return 'Main';
  return `${index + 1}${ordinalSuffix(index)} conversation`;
}

/**
 * FR-28/FR-30/AC-18: the replay glyph tooltip. The reason (why native forking
 * was unavailable) is appended when recorded.
 */
export function getReplayTooltip(conversation) {
  if (!conversation?.forkModeReason) return REPLAY_FORK_TOOLTIP_BASE;
  return `${REPLAY_FORK_TOOLTIP_BASE} ${conversation.forkModeReason}`;
}

/**
 * FR-16/FR-19: group forked conversations by their branch point so message
 * items can render always-visible switch icons (⑂ n popover for >3).
 * Entries carry the resolved display name for titles/popovers.
 * @param {Array<Object>} conversations
 * @returns {Map<string, Array<{conversation: Object, name: string}>>}
 */
export function groupForksByMessageId(conversations) {
  const groups = new Map();
  for (const conversation of conversations ?? []) {
    if (!conversation?.branchFromMessageId) continue;
    const index = (conversations ?? []).indexOf(conversation);
    const name = getConversationTabLabel(conversation, index, conversations);
    if (!groups.has(conversation.branchFromMessageId)) groups.set(conversation.branchFromMessageId, []);
    groups.get(conversation.branchFromMessageId).push({ conversation, name });
  }
  return groups;
}

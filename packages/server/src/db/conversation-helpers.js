import { databaseManager } from './DatabaseManager.js';

/**
 * Map a raw database row to a conversation object.
 * @param {Object} row - The raw database row
 * @returns {Object} The mapped conversation object
 */
export function mapConversationRow(row) {
  return {
    id: row.id,
    sessionId: row.session_id,
    name: row.name,
    summary: row.summary,
    summaryGeneratedAt: row.summary_generated_at,
    isActive: row.is_active === 1,
    claudeSessionId: row.claude_session_id,

    // Branching fields
    parentConversationId: row.parent_conversation_id || null,
    branchFromMessageId: row.branch_from_message_id || null,
    forkMode: row.fork_mode ?? null,
    forkModeReason: row.fork_mode_reason ?? null,

    // Token usage fields
    inputTokens: row.input_tokens || 0,
    outputTokens: row.output_tokens || 0,
    thinkingTokens: row.thinking_tokens || 0,
    cacheReadInputTokens: row.cache_read_input_tokens || 0,
    cacheCreationInputTokens: row.cache_creation_input_tokens || 0,
    webSearchRequests: row.web_search_requests || 0,
    contextWindow: row.context_window || 200000,
    model: row.model,

    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Execute the branch operation: create a new conversation branching from an
 * existing one at a specific message, copying earlier messages and adding a
 * new prompt.
 *
 * @param {Object} repo - The ConversationRepository instance
 * @param {string} conversationId - The source conversation ID
 * @param {string} messageId - The message ID to branch from
 * @param {Object} options - Branch options
 * @param {string|null} [options.name] - Optional name for the new conversation
 * @param {string} options.initialPrompt - The new prompt that replaces the branch point message
 * @returns {Object} The created branch conversation
 */
export function executeBranch(repo, conversationId, messageId, options) {
  const { name = null, initialPrompt, nativeResult = null } = options;
  const isFork = initialPrompt === undefined;
  if (!isFork && (!initialPrompt || !initialPrompt.trim())) {
    throw new Error('A prompt is required when branching');
  }
  const { sourceConv, branchMessage } = resolveBranchContext(repo, conversationId, messageId);
  const id = databaseManager.generateId();
  const now = Date.now();
  const branchName = name || deriveBranchName(repo, conversationId, isFork, initialPrompt);

  deactivateSiblingConversations(repo, sourceConv.sessionId, now);
  insertBranchConversation(repo, { id, now, sourceConv, branchName, conversationId, messageId, nativeResult });
  copyBranchMessages(repo, { id, sourceConv, conversationId, branchMessage, isFork, nativeResult });

  // Add the new prompt as the replacement for the original user message
  if (!isFork) {
    insertPromptMessage(repo, { id, sourceConv, initialPrompt, now });
  }

  return repo.getById(id);
}

function resolveBranchContext(repo, conversationId, messageId) {
  const sourceConv = repo.getById(conversationId);
  if (!sourceConv) {
    throw new Error('Source conversation not found');
  }
  const branchMessage = repo.db
    .prepare('SELECT rowid AS message_rowid, * FROM conversation_messages WHERE id = ? AND conversation_id = ?')
    .get(messageId, conversationId);
  if (!branchMessage) {
    throw new Error('Branch point message not found in conversation');
  }
  return { sourceConv, branchMessage };
}

// Prompt forks copy through the branch point inclusively; prompt branches
// copy only the messages before it. Names fall back to Fork / Fork N or a
// truncated prompt preview.
function deriveBranchName(repo, conversationId, isFork, initialPrompt) {
  if (!isFork) {
    return initialPrompt.length > 40 ? `${initialPrompt.substring(0, 40)}...` : initialPrompt;
  }
  const childCount = repo.db.prepare('SELECT COUNT(*) AS count FROM conversations WHERE parent_conversation_id = ?').get(conversationId).count;
  return childCount ? `Fork ${childCount + 1}` : 'Fork';
}

function deactivateSiblingConversations(repo, sessionId, now) {
  repo.db
    .prepare('UPDATE conversations SET is_active = 0, updated_at = ? WHERE session_id = ?')
    .run(now, sessionId);
}

function insertBranchConversation(repo, { id, now, sourceConv, branchName, conversationId, messageId, nativeResult }) {
  const forkMode = nativeResult?.handle ? 'native' : 'replay';
  const forkModeReason = nativeResult?.handle ? null : (nativeResult?.reason || 'Native forking was not available');
  repo.db
    .prepare(
      `INSERT INTO conversations (id, session_id, name, is_active, parent_conversation_id, branch_from_message_id, created_at, updated_at, fork_mode, fork_mode_reason)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, sourceConv.sessionId, branchName, conversationId, messageId, now, now, forkMode, forkModeReason);
}

// Prompt forks copy through the branch point inclusively; prompt branches
// copy only the messages before it.
function copyBranchMessages(repo, { id, sourceConv, conversationId, branchMessage, isFork, nativeResult }) {
  const messagesToCopy = repo.db
    .prepare(
      `SELECT * FROM conversation_messages
       WHERE conversation_id = ? AND (timestamp < ? OR (timestamp = ? AND rowid ${isFork ? '<=' : '<'} ?))
       ORDER BY timestamp ASC, rowid ASC`
    )
    .all(conversationId, branchMessage.timestamp, branchMessage.timestamp, branchMessage.message_rowid);

  if (nativeResult?.handle && messagesToCopy.some(msg => msg.agent_message_id && !nativeResult.mapping?.[msg.agent_message_id])) {
    throw new Error('Native transcript mapping was incomplete');
  }
  if (nativeResult?.handle) {
    repo.db.prepare('UPDATE conversations SET claude_session_id = ? WHERE id = ?').run(nativeResult.handle, id);
  }

  for (const msg of messagesToCopy) {
    insertCopiedMessage(repo, { id, sourceConv, msg, nativeResult });
  }
}

function insertCopiedMessage(repo, { id, sourceConv, msg, nativeResult }) {
  const newMsgId = databaseManager.generateId();
  const remappedId = nativeResult?.handle ? (nativeResult.mapping[msg.agent_message_id] || null) : null;
  repo.db
    .prepare(
      `INSERT INTO conversation_messages (id, session_id, conversation_id, role, content, tool_use, model, timestamp, agent_message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(newMsgId, sourceConv.sessionId, id, msg.role, msg.content, msg.tool_use, msg.model, msg.timestamp, remappedId);
}

function insertPromptMessage(repo, { id, sourceConv, initialPrompt, now }) {
  const promptMsgId = databaseManager.generateId();
  repo.db
    .prepare(
      `INSERT INTO conversation_messages (id, session_id, conversation_id, role, content, timestamp)
       VALUES (?, ?, ?, 'user', ?, ?)`
    )
    .run(promptMsgId, sourceConv.sessionId, id, initialPrompt.trim(), now);
}

/**
 * WebSocket message types
 */

export const WS_MESSAGE_TYPES = {
  // Client -> Server
  SUBSCRIBE_SESSION: 'subscribe:session',
  UNSUBSCRIBE_SESSION: 'unsubscribe:session',
  SUBSCRIBE_PROJECT: 'subscribe:project',
  UNSUBSCRIBE_PROJECT: 'unsubscribe:project',
  SUBSCRIBE_COMMAND_RUN_OUTPUT: 'subscribe:command_run_output',
  UNSUBSCRIBE_COMMAND_RUN_OUTPUT: 'unsubscribe:command_run_output',

  // Server -> Client
  SESSION_CREATED: 'session:created',
  SESSION_STATUS: 'session:status',
  SESSION_MESSAGE: 'session:message',
  SESSION_PARTIAL: 'session:partial',
  SESSION_ERROR: 'session:error',
  SESSION_DELETED: 'session:deleted',
  SESSION_WORK_LOG: 'session:work_log',
  SESSION_WORK_LOGS_ASSOCIATED: 'session:work_logs_associated',
  SESSION_THINKING_PARTIAL: 'session:thinking_partial',
  SESSION_SUMMARY_UPDATED: 'session:summary_updated',
  SESSION_SUMMARY_GENERATING: 'session:summary_generating',
  SESSION_UPDATED: 'session:updated',
  CANVAS_ADD: 'canvas:add',
  CANVAS_REMOVE: 'canvas:remove',
  CANVAS_UPDATE: 'canvas:update',
  TODOS_UPDATE: 'todos:update',
  CHANGES_UPDATE: 'changes:update',
  SESSION_PROMPT: 'session:prompt',
  SESSION_PROMPT_RESOLVED: 'session:prompt_resolved',

  // Conversation events
  CONVERSATION_CREATED: 'conversation:created',
  CONVERSATION_UPDATED: 'conversation:updated',
  CONVERSATION_DELETED: 'conversation:deleted',

  // Usage events
  SESSION_USAGE_UPDATE: 'session:usage_update',

  // Command button events
  COMMAND_RUN_OUTPUT: 'command:run:output',
  COMMAND_RUN_STARTED: 'command:run:started',
  COMMAND_RUN_COMPLETE: 'command:run:complete',
  COMMAND_RUN_ERROR: 'command:run:error',
  COMMAND_RUN_KILLED: 'command:run:killed',
  COMMAND_RUN_DELETED: 'command:run:deleted',
  COMMAND_RUN_OUTPUT_SUBSCRIBED: 'command:run:output_subscribed',
  COMMAND_RUN_OUTPUT_RESYNC_REQUIRED: 'command:run:output_resync_required',

  // System metrics events
  SYSTEM_METRICS: 'system:metrics',
  PROVIDER_ALLOWANCE_UPDATED: 'provider:allowance_updated',
  // Global, credential-free hint that active-provider ordering may have changed.
  PROVIDER_ALLOWANCE_PRIORITY_INVALIDATED: 'provider:allowance_priority_invalidated',
  // Provider create/update/delete changed the enabled allowance list. This
  // deliberately carries no provider configuration or credential data.
  PROVIDER_ALLOWANCE_LIST_INVALIDATED: 'provider:allowance_list_invalidated',

  // Kanban events
  KANBAN_BOARD_UPDATED: 'kanban:board_updated',
  KANBAN_CARD_MOVED: 'kanban:card_moved',
  KANBAN_CARD_ADDED: 'kanban:card_added',
  KANBAN_CARD_REMOVED: 'kanban:card_removed',
  // A lane worker selected a destination, but its card stays put until the
  // worker's run completes and the handoff can be performed safely.
  KANBAN_EXIT_LANE_DECLARED: 'kanban:exit_lane_declared',

  // Configuration reconciliation events. These carry canonical records after
  // a tier deletion or member loss rewrites a persisted tier reference.
  TEMPLATE_UPDATED: 'template:updated',
  PROJECT_DEFAULTS_UPDATED: 'project:defaults_updated',
  SUMMARY_SETTINGS_UPDATED: 'settings:summary_updated',

  // Fires after a tier, provider, or model-catalog mutation commits so every
  // connected client refetches canonical catalog state instead of acting on
  // a stale snapshot. Payload: `{ scope: 'tiers' | 'providers', revision }`.
  // Revisions are strictly increasing per server process; clients ignore any
  // revision that is not newer than the last one they applied, which makes
  // duplicate, delayed, and out-of-order delivery idempotent.
  CATALOG_INVALIDATED: 'catalog:invalidated',

  // Tier failover events
  TIER_FAILOVER: 'tier:failover',
  // The stored agent thread could not be restored (resume miss); the turn
  // continued from the conversation transcript instead (FR-29).
  CONTEXT_REPLAY: 'context:replay',
  // Fires for each session whose tier binding was repaired server-side
  // (tier deleted/emptied) so the open session can notify instead of
  // silently changing its model.
  TIER_DEGRADED: 'tier:degraded',
  // A card arrived at a lane with automation disabled; its entry intent is
  // durable queue state rather than a spawned session.
  KANBAN_ENTRY_QUEUED: 'kanban:entry_queued',
  // Re-enabling a lane drained queued entries back into automation.
  KANBAN_QUEUE_DRAINED: 'kanban:queue_drained',
};

/**
 * Create a WebSocket message
 * @param {string} type
 * @param {Object} payload
 * @returns {string}
 */
export function createMessage(type, payload) {
  return JSON.stringify({ type, ...payload });
}

/**
 * Parse a WebSocket message
 * @param {string} data
 * @returns {{ type: string, [key: string]: any } | null}
 */
export function parseMessage(data) {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

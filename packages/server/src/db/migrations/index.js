/**
 * Central registry of all database migrations in execution order.
 *
 * Each migration is idempotent (checks before acting), so the exact ordering
 * only matters where there are hard dependencies (e.g. a table must exist
 * before a column references it via FK).
 *
 * The ordering below mirrors the original #runMigrations() top-to-bottom flow
 * as closely as possible.
 */
import { sessionsMigrations } from './sessionsMigrations.js';
import { projectsMigrations } from './projectsMigrations.js';
import { conversationsMigrations } from './conversationsMigrations.js';
import { canvasItemsMigrations } from './canvasItemsMigrations.js';
import { miscMigrations } from './miscMigrations.js';
import { kanbanMigrations } from './kanbanMigrations.js';
import { providerMigrations } from './providerMigrations.js';
import { providerCommitAttributionMigrations } from './providerCommitAttributionMigrations.js';
import { modelTiersMigrations } from './modelTiersMigrations.js';

/**
 * Build a lookup map from a migrations array keyed by migration name.
 * @param {Array<{name: string, up: Function}>} migrations
 * @returns {Map<string, {name: string, up: Function}>}
 */
function toLookup(migrations) {
  const map = new Map();
  for (const m of migrations) {
    map.set(m.name, m);
  }
  return map;
}

const s = toLookup(sessionsMigrations);
const p = toLookup(projectsMigrations);
const c = toLookup(conversationsMigrations);
const ci = toLookup(canvasItemsMigrations);
const m = toLookup(miscMigrations);
const k = toLookup(kanbanMigrations);
const pr = toLookup(providerMigrations);
const pca = toLookup(providerCommitAttributionMigrations);
const mt = toLookup(modelTiersMigrations);

/**
 * Repair sessions whose parent link was lost during schema consolidation.
 *
 * Child sessions inherit their root session's worktree. When parent_session_id
 * is missing, the final UUID segment of git_worktree can identify the owning
 * root session. Only repair rows where that UUID belongs to another session in
 * the same project.
 */
export const repairMissingSessionParentsFromWorktree = {
  name: 'repair-missing-session-parents-from-worktree',
  up(db) {
    db.prepare(`
      UPDATE sessions
      SET parent_session_id = (
        SELECT parent.id
        FROM sessions AS parent
        WHERE parent.id = substr(sessions.git_worktree, length(sessions.git_worktree) - 35, 36)
          AND parent.project_id = sessions.project_id
          AND parent.id <> sessions.id
      )
      WHERE parent_session_id IS NULL
        AND git_worktree IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM sessions AS parent
          WHERE parent.id = substr(sessions.git_worktree, length(sessions.git_worktree) - 35, 36)
            AND parent.project_id = sessions.project_id
            AND parent.id <> sessions.id
        )
    `).run();
  },
};

/**
 * Flat, ordered list of every migration, matching the original execution order
 * from DatabaseManager.#runMigrations().
 *
 * @type {Array<{name: string, up: (db: import('better-sqlite3').Database) => void}>}
 */
// Validate that all migrations are properly defined
function validateMigrations(migrationsArray) {
  for (const migration of migrationsArray) {
    if (!migration || typeof migration.up !== 'function') {
      const name = migration?.name || 'unknown';
      throw new Error(`Migration "${name}" is undefined or missing an up() function`);
    }
  }
  return migrationsArray;
}

export const allMigrations = validateMigrations([
  // --- Workspace list activity column ---
  m.get('workspace-list-activity-column'),

  // --- Sessions initial columns ---
  s.get('sessions-add-cost_usd'),
  s.get('sessions-add-claude_session_id'),
  s.get('sessions-add-model'),
  s.get('sessions-add-provider_id-early'),
  s.get('sessions-add-effort_level'),

  // --- Projects columns ---
  p.get('projects-add-system_prompt'),
  p.get('projects-add-on_session_created'),
  p.get('projects-add-on_session_deleted'),
  p.get('projects-add-repo_url'),
  p.get('projects-add-worktree_path'),
  p.get('projects-add-pinned'),
  p.get('projects-drop-summary-columns'),

  // --- Sessions scheduling columns ---
  s.get('sessions-add-scheduled_at'),
  s.get('sessions-add-reschedule_delay_minutes'),
  s.get('sessions-add-auto_reschedule_enabled'),
  s.get('sessions-add-reschedule_on_token_limit'),
  s.get('sessions-add-reschedule_on_service_error'),
  s.get('sessions-add-max_reschedule_count'),
  s.get('sessions-add-max_total_tokens'),
  s.get('sessions-add-reschedule_count'),
  s.get('sessions-add-reschedule_at_token_count'),

  // --- Sessions status constraint migration (table recreation) ---
  s.get('sessions-migrate-status-constraint'),

  // --- Session summaries PR columns ---
  c.get('session_summaries-add-pr_merged'),
  c.get('session_summaries-add-pr_state'),
  c.get('session_summaries-add-has_merge_conflicts'),
  c.get('session_summaries-add-ci_status'),
  c.get('session_summaries-add-ci_failures'),
  c.get('session_summaries-add-last_summarized_message_id'),

  // --- Sessions template chaining ---
  s.get('sessions-add-next_template_id'),
  s.get('sessions-add-parent_session_id'),
  s.get('sessions-template-chaining-indexes'),

  // --- Message attachments ---
  c.get('message_attachments-add-file_path'),

  // --- Conversation messages: conversation_id ---
  c.get('conversation_messages-add-conversation_id'),

  // --- Migrate existing sessions to conversations ---
  c.get('conversations-migrate-existing-sessions'),

  // --- Canvas items ---
  ci.get('canvas_items-migrate-type-constraint'),
  ci.get('canvas_items-add-deleted_at'),
  ci.get('canvas_items-drop-label'),
  ci.get('canvas_items-add-updated_at'),

  // --- Conversations: claude_session_id + token usage ---
  c.get('conversations-add-claude_session_id'),
  c.get('conversations-add-input_tokens'),
  c.get('conversations-add-output_tokens'),
  c.get('conversations-add-thinking_tokens'),
  c.get('conversations-add-cache_read_input_tokens'),
  c.get('conversations-add-cache_creation_input_tokens'),
  c.get('conversations-add-web_search_requests'),
  c.get('conversations-add-context_window'),
  c.get('conversations-add-model'),

  // --- Sessions token usage ---
  s.get('sessions-add-input_tokens'),
  s.get('sessions-add-output_tokens'),
  s.get('sessions-add-thinking_tokens'),
  s.get('sessions-add-cache_read_input_tokens'),
  s.get('sessions-add-cache_creation_input_tokens'),
  s.get('sessions-add-web_search_requests'),
  s.get('sessions-add-context_window'),

  // --- Sessions archived / starred / manually_named ---
  s.get('sessions-add-archived'),
  s.get('sessions-add-starred'),
  s.get('sessions-add-manually_named'),
  s.get('sessions-add-pr_url_auto_link_disabled'),

  // --- Project session defaults table ---
  p.get('project_session_defaults-create-table'),

  // --- Command buttons ---
  m.get('command_buttons-add-show_on_list'),
  m.get('command_runs-create-output-chunks'),
  m.get('command-runs-preserve-raw-output-chunks'),
  m.get('command-runs-create-output-cleanup'),
  m.get('command-runs-add-output-cleanup-exhaustion'),

  // --- Session todos ---
  c.get('session_todos-add-conversation_id'),

  // --- Conversation branching ---
  c.get('conversations-add-parent_conversation_id'),
  c.get('conversations-add-branch_from_message_id'),

  // --- Sessions pending prompt / slash commands / pending model / auto send ---
  s.get('sessions-add-pending_prompt'),
  s.get('sessions-add-slash_commands'),
  s.get('sessions-add-pending_model'),
  s.get('sessions-add-auto_send_pending_prompt'),

  // --- Session templates ---
  m.get('session_templates-add-model'),
  m.get('session_templates-add-mode'),
  m.get('session_templates-add-effort_level'),
  m.get('session_templates-add-quick-response-fields'),

  // --- Conversation messages model ---
  c.get('conversation_messages-add-model'),

  // --- App settings table ---
  m.get('app_settings-create-table'),

  // --- Legacy model_providers cleanup ---
  pr.get('model_providers-cleanup-legacy'),

  // --- Providers + provider_models tables + seed ---
  pr.get('providers-create-tables'),
  pr.get('providers-add-kind'),
  pr.get('providers-add-commit_attribution_override'),
  pca.get('providers-normalize-commit_attribution_override'),
  pr.get('providers-seed-built-in'),
  pr.get('providers-seed-built-in-openai'),

  // --- Sessions provider_id (from providers FK) ---
  s.get('sessions-add-provider_id-from-providers'),

  // --- Project session defaults provider_id / effort_level ---
  p.get('project_session_defaults-add-provider_id'),
  p.get('project_session_defaults-add-effort_level'),

  // --- Update built-in models ---
  pr.get('providers-update-built-in-models'),

  // --- Sessions agent_type ---
  s.get('sessions-add-agent_type'),

  // --- Agent call logs table ---
  m.get('agent_call_logs-create-table'),

  // --- Kanban feature ---
  k.get('projects-add-kanban_enabled'),
  k.get('kanban-create-tables'),
  k.get('sessions-add-target_lane_id'),
  k.get('sessions-add-lane_trigger_depth'),
  k.get('session_templates-add-target_lane_id'),
  k.get('kanban_lanes-add-on_enter_prompt'),
  k.get('kanban_lanes-add-agent-settings'),
  k.get('kanban_lanes-add-completion_target_lane_id'),

  // --- Sessions default mode / thinking defaults (table recreation) ---
  s.get('sessions-migrate-default-mode-thinking'),

  // --- Update built-in Opus model to 4.7 ---
  pr.get('providers-update-built-in-opus-4-7'),

  // --- Widen providers kind CHECK constraint to include 'google' ---
  pr.get('providers-widen-kind-check-google'),

  // --- Historical Google seed migration (no-op) ---
  pr.get('providers-seed-built-in-google'),

  // --- Widen providers kind CHECK constraint to include 'meta' ---
  pr.get('providers-widen-kind-check-meta'),

  // --- Seed built-in Meta provider + Muse models ---
  pr.get('providers-seed-built-in-meta'),
  pr.get('providers-widen-kind-check-xai'),
  pr.get('providers-seed-built-in-xai'),

  // --- Historical Gemini model update (no-op) ---
  pr.get('providers-update-gemini-flash-lite-model'),

  // --- Backfill official OpenAI commit attribution ---
  pr.get('providers-backfill-built-in-openai-attribution'),

  // --- Update built-in Opus model to 4.8 ---
  pr.get('providers-update-built-in-opus-4-8'),

  // --- Project session defaults: add 'current' git mode ---
  p.get('project_session_defaults-git_mode-add-current'),

  // --- Repair missing session parent links from worktree paths ---
  repairMissingSessionParentsFromWorktree,

  // --- Session summaries workflow fingerprint ---
  c.get('session_summaries-add-workflow_fingerprint'),

  // --- Session summaries own LLM-generated content (incremental merge approach) ---
  c.get('session_summaries-add-own_short_summary'),
  c.get('session_summaries-add-own_full_summary'),
  c.get('session_summaries-add-own_key_actions'),
  c.get('session_summaries-add-own_files_modified'),
  c.get('session_summaries-add-own_outcome'),

  // --- Providers enable/disable flag (appended last to keep column order
  //     stable relative to the providers-widen-kind-check-google table swap) ---
  pr.get('providers-add-enabled'),

  // --- Update built-in Sonnet model to Sonnet 5 ---
  pr.get('providers-update-built-in-sonnet-5'),

  // --- Add built-in Fable 5 model ---
  pr.get('provider-models-widen-tier-check-fable'),
  pr.get('providers-seed-built-in-fable-5'),

  // --- Per-model enabled state and user-controlled ordering ---
  pr.get('provider-models-add-enabled'),
  pr.get('provider-models-add-sort-order'),
  pr.get('provider-models-backfill-sort-order'),
  pr.get('provider-models-sync-built-in-catalogs'),

  // --- Configurable built-in model choices: lifecycle, soft removal, and
  //     catalog-driven defaults (FRD-built-in-model-choices.md). Supersedes
  //     the retired gpt-5.5-only special case with a general mechanism. ---
  pr.get('provider-models-add-lifecycle'),
  pr.get('provider-models-add-catalog-managed'),
  pr.get('provider-models-add-removed-at'),
  pr.get('provider-models-dedupe-active-identity'),
  pr.get('provider-models-unique-active-identity-index'),
  pr.get('provider-models-sync-catalog-lifecycle'),
  pr.get('provider-models-disable-older-lifecycle-once'),

  // --- Pending conversation ID for existing-message retry on reschedule ---
  s.get('sessions-add-pending_conversation_id'),

  // --- Repair sessions with ISO text in scheduled_at (should be epoch ms integers) ---
  s.get('sessions-repair-scheduled_at-iso-text'),

  // --- Drop dormant per-session/per-template targetLaneId routing flag ---
  k.get('sessions-drop-target_lane_id'),
  k.get('session_templates-drop-target_lane_id'),

  // --- Model tiers (cross-model failover v1) ---
  mt.get('model_tiers-create-tables'),
  mt.get('sessions-add-resolved_model'),
  mt.get('sessions-add-last-executed-pair'),
  // Present before the historical Kanban cutover so its copy SQL can retain it.
  mt.get('model-tiers-provider-pair-columns'),
  // After model_tier_members and sessions.resolved_model exist so the sweep
  // can degrade emptied tiers in the same transaction. The originally planned
  // slot after disable-older-lifecycle-once is too early on upgraded DBs.
  pr.get('provider-models-sweep-non-grok-discovered-once'),
  mt.get('model-tiers-repair-members-and-unique-indexes'),

  // --- Reserve the Model Tier reference prefix from concrete provider ids ---
  mt.get('provider-models-reserve-tier-reference-prefix'),

  // --- Per-tier automatic failover flag (mid-session tier failover FRD §6) ---
  mt.get('model-tiers-auto-failover-flag'),

  // --- Normalize retired Claude model ids in CONFIG columns only ---
  // (lanes/templates/defaults. Record columns like sessions.model are preserved.)
  m.get('normalize-stale-claude-model-ids'),

  // --- Durable Kanban lane-run workflow ---
  // This must precede the sessions-table recreation below.  The recreation
  // copies the complete current sessions shape, including these columns.
  k.get('kanban-add-lane-run-workflow'),

  // --- FR-5 lifecycle dimensions: execution_state + subtree_outcome ---
  // Also must precede the sessions-table recreation below, for the same reason.
  k.get('kanban-add-lane-run-execution-state'),

  // --- Remove the retired agent-driven completion token state ---
  k.get('kanban-drop-agent-workflow-completion-tokens'),

  // --- Enforce immutable session parentage (deferred ON DELETE NO ACTION + trigger) ---
  // Must run after repairMissingSessionParentsFromWorktree so that one-time
  // NULL -> value backfill has already happened before the trigger is asserted.
  s.get('sessions-immutable-parent_session_id'),

  // --- Kanban hard cutover: lane configuration is the only execution mode ---
  k.get('kanban-drop-completion-mode-hard-cutover'),

  // --- Durable Kanban delivery, observability, and API operation ownership ---
  // Keep these after the lane-run tables are created. Existing databases need
  // the additive delivery columns even though fresh databases get them from
  // schema.sql.
  k.get('kanban-lane-entry-retry-schedule'),
  k.get('kanban-durable-delivery-and-api-operations'),
  k.get('kanban-delivery-health-status-index'),
  k.get('kanban-api-operation-leases-and-canonical-responses'),
  k.get('kanban-lane-run-declared-exit-lane'),
  k.get('kanban-drop-exit-lane-caller-attribution'),
  k.get('kanban-deferred-card-move-turn-fence'),

  // --- Remove the dead lane-trigger recursion counter (cap it fed was removed) ---
  k.get('sessions-drop-lane_trigger_depth'),
  k.get('kanban-drop-deferred-card-move-turn-fence'),
  k.get('kanban-routing-observability'),
  k.get('kanban_lanes-add-concurrency_limit'),
  k.get('kanban_cards-add-entry-queued'),
  k.get('kanban_lanes-add-automation_enabled'),
  k.get('kanban-routing-audit-add-queue-context'),

  // --- Sessions blocked on agent input ---
  // Keep this last: it is additive and must run for databases created before
  // pending_agent_input was added to schema.sql.
  s.get('sessions-add-pending_agent_input'),

  // --- Server-derived origin of user-created scheduled follow-ups ---
  s.get('sessions-add-pending_interactive'),

  // Remove unsupported provider records after all schema dependencies exist.
  {
    name: 'remove-google-providers',
    up(db) {
      db.transaction(() => {
        for (const [table, column] of [
          ['session_templates', 'provider_id'],
          ['project_session_defaults', 'provider_id'],
          ['kanban_lanes', 'on_enter_provider_id'],
          ['sessions', 'provider_id'],
          ['sessions', 'pending_provider_id'],
        ]) {
          db.prepare(`UPDATE ${table} SET ${column} = NULL WHERE ${column} IN (SELECT id FROM providers WHERE kind = 'google')`).run();
        }
        db.prepare("DELETE FROM providers WHERE kind = 'google'").run();
      })();
    },
  },
]);

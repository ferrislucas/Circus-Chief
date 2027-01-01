import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { describe, it, expect, vi } from 'vitest';
import { CLAUDE_MODELS, MUSE_MODELS, buildTierRef } from '@circuschief/shared';
import { seedBuiltInAnthropicProvider, seedBuiltInMetaProvider, seedBuiltInXaiProvider, widenProvidersKindCheck, sweepNonGrokDiscoveredModelsOnce } from './providerMigrationHelpers.js';
import { allMigrations } from './index.js';
import { seedBaselineData } from '../seedBaselineData.js';
import { getModels } from '../providerModelOperations.js';
import { GROK_DISCOVERY_DESCRIPTION } from '../../services/grokModelIdentity.js';
import { logger } from '../../logger.js';
import { databaseManager } from '../DatabaseManager.js';
import {
  modelTiers,
  projects,
  projectDefaults,
  sessions,
} from '../../database.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Minimal schema matching the 'providers-create-tables' migration, enough to
 * exercise seedBuiltInAnthropicProvider() in isolation from the rest of the
 * migration chain (which would otherwise mask gaps in the seed helper itself
 * via the later catalog-sync migration).
 */
function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT,
      auth_token TEXT,
      api_timeout_ms INTEGER,
      additional_env_vars TEXT,
      commit_attribution_override TEXT,
      is_built_in INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'anthropic' CHECK(kind IN ('anthropic','openai','google')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );

    CREATE TABLE provider_models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT,
      tier TEXT CHECK(tier IN ('fable', 'opus', 'sonnet', 'haiku', 'custom')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );
  `);
  return db;
}

describe('seedBuiltInAnthropicProvider (single source of truth: CLAUDE_MODELS)', () => {
  it('seeds exactly the model ids in CLAUDE_MODELS -- including claude-opus-5 -- on a fresh DB', () => {
    const db = freshDb();
    try {
      seedBuiltInAnthropicProvider(db);

      const rows = db
        .prepare('SELECT model_id FROM provider_models WHERE provider_id = ?')
        .all('anthropic-default');

      expect(rows.map((r) => r.model_id).sort()).toEqual(
        CLAUDE_MODELS.map((m) => m.id).sort()
      );
    } finally {
      db.close();
    }
  });

  it('derives display name, description, and tier from CLAUDE_MODELS for every seeded row', () => {
    const db = freshDb();
    try {
      seedBuiltInAnthropicProvider(db);

      const rows = db
        .prepare('SELECT model_id, display_name, description, tier FROM provider_models WHERE provider_id = ?')
        .all('anthropic-default');
      const byModelId = new Map(rows.map((r) => [r.model_id, r]));

      for (const model of CLAUDE_MODELS) {
        const row = byModelId.get(model.id);
        expect(row).toBeDefined();
        expect(row.display_name).toBe(model.name);
        expect(row.description).toBe(model.description);
        expect(row.tier).toBe(model.tier);
      }
    } finally {
      db.close();
    }
  });

  it('is idempotent: running it twice does not duplicate or error', () => {
    const db = freshDb();
    try {
      seedBuiltInAnthropicProvider(db);
      seedBuiltInAnthropicProvider(db);

      const rows = db
        .prepare('SELECT model_id FROM provider_models WHERE provider_id = ?')
        .all('anthropic-default');

      expect(rows.map((r) => r.model_id).sort()).toEqual(
        CLAUDE_MODELS.map((m) => m.id).sort()
      );
    } finally {
      db.close();
    }
  });
});

/**
 * Same table shape as freshDb() but with the post-'providers-widen-kind-
 * check-meta' CHECK, so seedBuiltInMetaProvider() can insert kind='meta'.
 */
function freshDbWithMetaKind() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT,
      auth_token TEXT,
      api_timeout_ms INTEGER,
      additional_env_vars TEXT,
      commit_attribution_override TEXT,
      is_built_in INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'anthropic' CHECK(kind IN ('anthropic','openai','google','meta')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );

    CREATE TABLE provider_models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT,
      tier TEXT CHECK(tier IN ('fable', 'opus', 'sonnet', 'haiku', 'custom')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );
  `);
  return db;
}

describe('seedBuiltInMetaProvider (single source of truth: MUSE_MODELS)', () => {
  it('seeds the meta-default provider row plus exactly the model ids in MUSE_MODELS', () => {
    const db = freshDbWithMetaKind();
    try {
      seedBuiltInMetaProvider(db);

      const provider = db
        .prepare('SELECT id, name, kind, is_built_in FROM providers WHERE id = ?')
        .get('meta-default');
      expect(provider).toMatchObject({
        id: 'meta-default',
        name: 'Meta (Official)',
        kind: 'meta',
        is_built_in: 1,
      });

      const rows = db
        .prepare('SELECT model_id FROM provider_models WHERE provider_id = ?')
        .all('meta-default');
      expect(rows.map((r) => r.model_id).sort()).toEqual(
        MUSE_MODELS.map((m) => m.id).sort()
      );
    } finally {
      db.close();
    }
  });

  it('derives display name/description from MUSE_MODELS with fixed custom tier', () => {
    const db = freshDbWithMetaKind();
    try {
      seedBuiltInMetaProvider(db);

      const rows = db
        .prepare('SELECT model_id, display_name, description, tier FROM provider_models WHERE provider_id = ?')
        .all('meta-default');
      const byModelId = new Map(rows.map((r) => [r.model_id, r]));

      for (const model of MUSE_MODELS) {
        const row = byModelId.get(model.id);
        expect(row).toBeDefined();
        expect(row.display_name).toBe(model.name);
        expect(row.description).toBe(model.description);
        expect(row.tier).toBe('custom');
      }
    } finally {
      db.close();
    }
  });

  it('is idempotent: running it twice does not duplicate or error', () => {
    const db = freshDbWithMetaKind();
    try {
      seedBuiltInMetaProvider(db);
      seedBuiltInMetaProvider(db);

      const rows = db
        .prepare('SELECT model_id FROM provider_models WHERE provider_id = ?')
        .all('meta-default');
      expect(rows.map((r) => r.model_id).sort()).toEqual(
        MUSE_MODELS.map((m) => m.id).sort()
      );
    } finally {
      db.close();
    }
  });
});

describe('seedBuiltInXaiProvider', () => {
  it('seeds xai-default with no models and does not duplicate on rerun', () => {
    const db = freshDbWithMetaKind();
    try {
      widenProvidersKindCheck(db, ['anthropic', 'openai', 'google', 'meta', 'xai']);
      seedBuiltInXaiProvider(db);
      seedBuiltInXaiProvider(db);
      const provider = db
        .prepare('SELECT id, name, kind, is_built_in, auth_token, base_url FROM providers WHERE id = ?')
        .get('xai-default');
      expect(provider).toMatchObject({
        id: 'xai-default',
        name: 'xAI (Official)',
        kind: 'xai',
        is_built_in: 1,
        auth_token: null,
        base_url: null,
      });
      const models = db.prepare('SELECT model_id FROM provider_models WHERE provider_id = ?').all('xai-default');
      expect(models).toEqual([]);
    } finally {
      db.close();
    }
  });
});

const META_KINDS = ['anthropic', 'openai', 'google', 'meta'];

/**
 * A 12-column providers table mirroring a live install that already ran
 * 'providers-add-enabled': built-ins plus a user-disabled custom provider,
 * child model rows (CASCADE guard), and a stale empty providers_new left
 * behind by a previously crashed swap. This is the exact state that crashed
 * boot with "table providers_new has 11 columns but 12 values were
 * supplied" under the first hardcoded version of this migration.
 */
function liveDbWithEnabled() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT,
      auth_token TEXT,
      api_timeout_ms INTEGER,
      additional_env_vars TEXT,
      commit_attribution_override TEXT,
      is_built_in INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'anthropic' CHECK(kind IN ('anthropic','openai','google')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      enabled INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE provider_models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT,
      tier TEXT CHECK(tier IN ('fable', 'opus', 'sonnet', 'haiku', 'custom')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );

    CREATE TABLE providers_new (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO providers (id, name, kind, is_built_in, enabled) VALUES
       ('anthropic-default', 'Anthropic (Official)', 'anthropic', 1, 1),
       ('openai-default', 'OpenAI (Official)', 'openai', 1, 1),
       ('custom-1', 'Custom', 'anthropic', 0, 0)`
  ).run();
  db.prepare(
    `INSERT INTO provider_models (id, provider_id, model_id, display_name) VALUES
       ('m1', 'anthropic-default', 'claude-opus-5', 'Opus 5'),
       ('m2', 'custom-1', 'my-model', 'Mine')`
  ).run();
  return db;
}

describe('widenProvidersKindCheck', () => {
  it('widens the CHECK on a 12-column live-shaped table without losing rows, enabled flags, or models', () => {
    const db = liveDbWithEnabled();
    try {
      widenProvidersKindCheck(db, META_KINDS);

      // Stale swap copy is gone; CHECK permits meta.
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'providers_new'").get())
        .toBeUndefined();
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'providers'").get().sql;
      expect(sql).toContain("'meta'");

      // Column count and every row (including enabled=0) preserved.
      expect(db.prepare('PRAGMA table_info(providers)').all()).toHaveLength(12);
      expect(db.prepare('SELECT id, kind, enabled FROM providers ORDER BY id').all()).toEqual([
        { id: 'anthropic-default', kind: 'anthropic', enabled: 1 },
        { id: 'custom-1', kind: 'anthropic', enabled: 0 },
        { id: 'openai-default', kind: 'openai', enabled: 1 },
      ]);

      // Child model rows survived (no CASCADE wipe during the swap).
      expect(db.prepare('SELECT COUNT(*) c FROM provider_models').get().c).toBe(2);

      // A meta-kind provider can now be stored.
      db.prepare(
        "INSERT INTO providers (id, name, kind, is_built_in) VALUES ('meta-default', 'Meta (Official)', 'meta', 1)"
      ).run();
      expect(db.prepare("SELECT kind FROM providers WHERE id = 'meta-default'").get().kind)
        .toBe('meta');
    } finally {
      db.close();
    }
  });

  it('also works on the 11-column pre-enabled shape', () => {
    const db = freshDb();
    try {
      db.prepare(
        "INSERT INTO providers (id, name, kind) VALUES ('anthropic-default', 'A', 'anthropic')"
      ).run();
      widenProvidersKindCheck(db, META_KINDS);

      expect(db.prepare('PRAGMA table_info(providers)').all()).toHaveLength(11);
      expect(db.prepare('SELECT COUNT(*) c FROM providers').get().c).toBe(1);
      db.prepare("INSERT INTO providers (id, name, kind) VALUES ('m', 'M', 'meta')").run();
      expect(db.prepare("SELECT kind FROM providers WHERE id = 'm'").get().kind).toBe('meta');
    } finally {
      db.close();
    }
  });

  // Finding #12: the table rebuild hardcodes the kind column shape, so pin
  // the live contract — a future rebuild must preserve NOT NULL and the
  // 'anthropic' default rather than silently relaxing either. No
  // re-migration: this only asserts what live DBs already have.
  it("preserves the live kind default and nullability across the rebuild (finding #12)", () => {
    const db = liveDbWithEnabled();
    try {
      widenProvidersKindCheck(db, META_KINDS);
      const kind = db.prepare('PRAGMA table_info(providers)').all().find((c) => c.name === 'kind');
      expect(kind.notnull).toBe(1);
      expect(kind.dflt_value).toBe("'anthropic'");
      // The default actually applies: omitting kind yields 'anthropic'.
      db.prepare("INSERT INTO providers (id, name) VALUES ('default-kind', 'D')").run();
      expect(db.prepare("SELECT kind FROM providers WHERE id = 'default-kind'").get().kind).toBe('anthropic');
    } finally {
      db.close();
    }
  });

  it('is safe to run twice (mimics ledger-less re-runs on every startup)', () => {
    const db = liveDbWithEnabled();
    try {
      widenProvidersKindCheck(db, META_KINDS);
      widenProvidersKindCheck(db, META_KINDS);
      expect(db.prepare('SELECT COUNT(*) c FROM providers').get().c).toBe(3);
      expect(db.prepare('SELECT COUNT(*) c FROM provider_models').get().c).toBe(2);
    } finally {
      db.close();
    }
  });

  // Finding #4: the DROP/COPY/RENAME swap must run inside a single
  // transaction — a crash or error mid-swap must leave the original table
  // (and its child rows) intact instead of a half-renamed database.
  it('rolls back to the intact original table when the swap fails mid-way (finding #4)', () => {
    const db = liveDbWithEnabled();
    try {
      const before = db.prepare('SELECT id, kind, enabled FROM providers ORDER BY id').all();
      const originalExec = db.exec.bind(db);
      let calls = 0;
      db.exec = (...args) => {
        calls += 1;
        // Call 1 is BEGIN IMMEDIATE; call 2 is the swap block itself.
        if (calls === 2) throw new Error('injected mid-swap failure');
        return originalExec(...args);
      };
      try {
        expect(() => widenProvidersKindCheck(db, META_KINDS)).toThrow(/injected mid-swap failure/);
      } finally {
        db.exec = originalExec;
      }

      // Original table intact with every row; the stale swap copy was never
      // touched (the swap block never ran), so it is still the stale shape.
      expect(db.prepare('SELECT id, kind, enabled FROM providers ORDER BY id').all()).toEqual(before);
      expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'providers_new'").get().sql)
        .toContain('name TEXT NOT NULL');
      expect(db.prepare('SELECT COUNT(*) c FROM provider_models').get().c).toBe(2);
      // FK enforcement restored after the failed swap.
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });

  it('runs the swap statements inside a single transaction (finding #4)', () => {
    const db = liveDbWithEnabled();
    try {
      const originalExec = db.exec.bind(db);
      const statements = [];
      db.exec = (...args) => {
        statements.push(String(args[0] || ''));
        return originalExec(...args);
      };
      try {
        widenProvidersKindCheck(db, META_KINDS);
      } finally {
        db.exec = originalExec;
      }

      expect(statements[0]).toMatch(/BEGIN IMMEDIATE/i);
      expect(statements[statements.length - 1]).toMatch(/COMMIT/i);
      const swapBlock = statements.find((sql) => sql.includes('ALTER TABLE providers_new RENAME TO providers'));
      expect(swapBlock).toBeDefined();
      expect(statements.indexOf(swapBlock)).toBeGreaterThan(0);
      expect(statements.indexOf(swapBlock)).toBeLessThan(statements.length - 1);
    } finally {
      db.close();
    }
  });

  it('does nothing when providers does not exist', () => {
    const db = new Database(':memory:');
    try {
      expect(() => widenProvidersKindCheck(db, META_KINDS)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('fails loudly instead of silently dropping a future UNIQUE constraint', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL DEFAULT 'anthropic' CHECK(kind IN ('anthropic','openai','google'))
        );
      `);
      expect(() => widenProvidersKindCheck(db, META_KINDS)).toThrow(/UNIQUE|constraint|drop/i);
    } finally {
      db.close();
    }
  });
});

/**
 * Slice C (PR #1063 remediation, Issue 3): this proved that a dedicated
 * `transitionBuiltInOpus48ToOlderOnce` migration did no necessary work on any
 * database state actually reachable in this repository's history, and was
 * fully redundant with the general `disableOlderLifecycleModelsOnce`
 * mechanism -- so it was deleted (see providerMigrationHelpers.js and
 * providerMigrations.js history). It was meant to protect an intermediate
 * release where the general older-lifecycle-once marker had already fired
 * before Opus 4.8 was reclassified `lifecycle: 'older'`; that intermediate
 * release never shipped -- the entire lifecycle/enabled/sort_order/
 * soft-removal mechanism and the Opus 4.8 reclassification landed together,
 * unreleased, in this same branch.
 *
 * These are now permanent regression tests: they run the full migration
 * chain (`allMigrations`, which no longer contains any dedicated transition
 * migration) against two fixtures --
 *   (a) a fresh install (current schema.sql + current seedBaselineData), and
 *   (b) a database "upgraded from origin/main" -- reconstructed from the
 *       schema and seeding logic actually present on origin/main at commit
 *       e2b6a378 (captured in __fixtures__/pre-lifecycle-schema-origin-main-e2b6a378.sql),
 *       which predates this branch's entire lifecycle/enabled/sort_order/
 *       soft-removal mechanism --
 * and assert both converge to Opus 4.8 disabled via `disableOlderLifecycleModelsOnce`
 * alone, guarding against a future regression reintroducing the need for a
 * dedicated transition migration without one being added back.
 */
describe('Opus 4.8 lifecycle disable (Slice C: no dedicated transition migration needed)', () => {
  const REMOVED_MIGRATION_NAME = 'provider-models-transition-opus-4-8-to-older-once';

  it('the dedicated transition migration was removed and is not registered', () => {
    expect(allMigrations.some((m) => m.name === REMOVED_MIGRATION_NAME)).toBe(false);
  });

  it('fresh install: Opus 4.8 ends up disabled by disableOlderLifecycleModelsOnce alone', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      const schema = readFileSync(join(__dirname, '..', '..', 'schema.sql'), 'utf-8');
      db.exec(schema);
      seedBaselineData(db);
      for (const migration of allMigrations) {
        migration.up(db);
      }

      const opus48 = getModels(db, 'anthropic-default').find((m) => m.modelId === 'claude-opus-4-8');
      expect(opus48).toBeDefined();
      expect(opus48.enabled).toBe(false);
    } finally {
      db.close();
    }
  });

  it('upgraded from origin/main (pre-lifecycle schema + seeding): Opus 4.8 ends up disabled by disableOlderLifecycleModelsOnce alone', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      const legacySchema = readFileSync(
        join(__dirname, '__fixtures__', 'pre-lifecycle-schema-origin-main-e2b6a378.sql'),
        'utf-8'
      );
      db.exec(legacySchema);

      // Mirrors origin/main's seedBaselineData.js seedBuiltInProviders() as of
      // commit e2b6a378 (hand-maintained anthropic list, pre-CLAUDE_MODELS
      // derivation; Opus 4.8 is the current/enabled default there).
      const now = Date.now();
      db.prepare(
        `INSERT OR IGNORE INTO providers (id, name, base_url, auth_token, kind, is_built_in, created_at, updated_at)
         VALUES ('anthropic-default', 'Anthropic (Official)', NULL, NULL, 'anthropic', 1, ?, ?)`
      ).run(now, now);
      const legacyAnthropicModels = [
        { id: 'anthropic-fable', modelId: 'claude-fable-5', displayName: 'Fable 5', tier: 'fable' },
        { id: 'anthropic-haiku', modelId: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', tier: 'haiku' },
        { id: 'anthropic-sonnet', modelId: 'claude-sonnet-5', displayName: 'Sonnet 5', tier: 'sonnet' },
        { id: 'anthropic-opus', modelId: 'claude-opus-4-6', displayName: 'Opus 4.6', tier: 'opus' },
        { id: 'anthropic-opus-4-7', modelId: 'claude-opus-4-7', displayName: 'Opus 4.7', tier: 'opus' },
        { id: 'anthropic-opus-4-8', modelId: 'claude-opus-4-8', displayName: 'Opus 4.8', tier: 'opus' },
      ];
      const insertModel = db.prepare(
        `INSERT OR IGNORE INTO provider_models (id, provider_id, model_id, display_name, description, tier, created_at)
         VALUES (?, 'anthropic-default', ?, ?, NULL, ?, ?)`
      );
      for (const model of legacyAnthropicModels) {
        insertModel.run(model.id, model.modelId, model.displayName, model.tier, now);
      }
      // Note: this legacy schema predates the `enabled` column entirely (it's
      // added by the `provider-models-add-enabled` migration below, defaulting
      // every existing row -- including Opus 4.8 -- to enabled=1), which is
      // exactly the pre-lifecycle state this fixture is meant to represent.

      for (const migration of allMigrations) {
        migration.up(db);
      }

      const opus48 = getModels(db, 'anthropic-default').find((m) => m.modelId === 'claude-opus-4-8');
      expect(opus48).toBeDefined();
      expect(opus48.enabled).toBe(false);
    } finally {
      db.close();
    }
  });
});

const SWEEP_MARKER = 'provider_models_sweep_non_grok_discovered_v1';
const GROK_IDS = ['grok-4.7', 'grok-4.6', 'grok-4.5'];
const NON_GROK_IDS = [
  'default', 'composer-2.5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5',
  'claude-opus-4-8', 'gemini-4-neon', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol',
  'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon',
  'gpt-5.6-sol', 'gpt-5.5', 'claude-fable-5-2', 'gpt-6.3-astra', 'gpt-6.2-astra',
  'gpt-6-astra', 'claude-fable-5-1', 'claude-fable-5', 'gemini-3.8-flash',
  'muse-spark-1.3', 'gpt-6.1-terra', 'gpt-5.6-terra', 'claude-sonnet-5-6',
  'claude-sonnet-5-5', 'muse-wonder-1.0', 'claude-sonnet-5', 'claude-sonnet-4-6',
  'gpt-5.3-codex', 'claude-opus-4-7', 'gpt-5.4', 'claude-opus-4-6', 'claude-opus-4-5',
  'gpt-5.2', 'gpt-6-luna', 'gpt-5.6-luna', 'gemini-3.1-pro', 'gpt-5.4-mini',
  'gpt-5.4-nano', 'claude-haiku-5-5', 'claude-haiku-4-5', 'gpt-5.1', 'gemini-3-flash',
  'gemini-3.5-flash', 'claude-sonnet-4', 'gemini-2.5-flash', 'kimi-k3', 'kimi-k2.7-code',
  'glm-5.2', 'glm-5p3', 'glm-5p3-flash', 'aws-bedrock-ergo-1-0', 'deepseek-v41-flash-1017',
  'muse-ember-1.1',
];

function migratedDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const schema = readFileSync(join(__dirname, '..', '..', 'schema.sql'), 'utf-8');
  db.exec(schema);
  seedBaselineData(db);
  for (const migration of allMigrations) {
    migration.up(db);
  }
  return db;
}

function insertDiscoveryRow(db, providerId, modelId, description = GROK_DISCOVERY_DESCRIPTION) {
  db.prepare(
    `INSERT INTO provider_models (id, provider_id, model_id, display_name, description, tier, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, 'custom', 1, ?)`
  ).run(`${providerId}:${modelId}`, providerId, modelId, modelId, description, Date.now());
}

function sweepDb() {
  const db = migratedDb();
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(SWEEP_MARKER);
  for (const modelId of [...GROK_IDS, ...NON_GROK_IDS]) {
    insertDiscoveryRow(db, 'xai-default', modelId);
  }
  return db;
}

function markerExists(db) {
  return Boolean(db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(SWEEP_MARKER));
}

describe('sweepNonGrokDiscoveredModelsOnce', () => {
  it('soft-removes the 57 non-Grok discovery rows and writes the marker', () => {
    const db = sweepDb();
    try {
      expect(NON_GROK_IDS).toHaveLength(57);
      expect(sweepNonGrokDiscoveredModelsOnce(db)).toEqual({ removed: 57 });
      expect(getModels(db, 'xai-default').map((m) => m.modelId).sort()).toEqual([...GROK_IDS].sort());
      const removed = db.prepare(
        `SELECT COUNT(*) AS n FROM provider_models
         WHERE provider_id = 'xai-default' AND removed_at IS NOT NULL
           AND description = ?`
      ).get(GROK_DISCOVERY_DESCRIPTION);
      expect(removed.n).toBe(57);
      expect(markerExists(db)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('leaves a user-added non-Grok row on xai-default untouched', () => {
    const db = migratedDb();
    try {
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(SWEEP_MARKER);
      insertDiscoveryRow(db, 'xai-default', 'claude-opus-5', 'Custom');
      sweepNonGrokDiscoveredModelsOnce(db);
      const row = db.prepare(
        `SELECT removed_at AS removedAt FROM provider_models
         WHERE provider_id = 'xai-default' AND model_id = 'claude-opus-5'`
      ).get();
      expect(row.removedAt).toBeNull();
    } finally {
      db.close();
    }
  });

  it('leaves a discovery-signature row on another provider untouched', () => {
    const db = sweepDb();
    try {
      insertDiscoveryRow(db, 'openai-default', 'claude-opus-5');
      sweepNonGrokDiscoveredModelsOnce(db);
      const row = db.prepare(
        `SELECT removed_at AS removedAt FROM provider_models
         WHERE provider_id = 'openai-default' AND model_id = 'claude-opus-5'`
      ).get();
      expect(row.removedAt).toBeNull();
    } finally {
      db.close();
    }
  });

  it('is a no-op on a second run', () => {
    const db = sweepDb();
    try {
      sweepNonGrokDiscoveredModelsOnce(db);
      const before = db.prepare(
        `SELECT id, removed_at AS removedAt FROM provider_models WHERE provider_id = 'xai-default' ORDER BY id`
      ).all();
      expect(sweepNonGrokDiscoveredModelsOnce(db)).toEqual({ removed: 0 });
      const after = db.prepare(
        `SELECT id, removed_at AS removedAt FROM provider_models WHERE provider_id = 'xai-default' ORDER BY id`
      ).all();
      expect(after).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('is a no-op on a fresh database and still writes the marker', () => {
    const db = migratedDb();
    try {
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(SWEEP_MARKER);
      expect(sweepNonGrokDiscoveredModelsOnce(db)).toEqual({ removed: 0 });
      expect(markerExists(db)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('logs the swept count once and stays silent on a zero-row run', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const db = sweepDb();
    const fresh = migratedDb();
    try {
      sweepNonGrokDiscoveredModelsOnce(db);
      expect(info).toHaveBeenCalledTimes(1);
      expect(String(info.mock.calls[0][0])).toContain('57');
      info.mockClear();
      fresh.prepare('DELETE FROM app_settings WHERE key = ?').run(SWEEP_MARKER);
      sweepNonGrokDiscoveredModelsOnce(fresh);
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      db.close();
      fresh.close();
    }
  });

  it('keeps a swept row resolvable through includeRemoved', () => {
    const db = sweepDb();
    try {
      sweepNonGrokDiscoveredModelsOnce(db);
      expect(getModels(db, 'xai-default', { includeRemoved: true }).some((m) => m.modelId === 'claude-opus-5')).toBe(true);
      expect(getModels(db, 'xai-default').some((m) => m.modelId === 'claude-opus-5')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('registers the sweep after every table and column its degradation SQL reads', () => {
    const names = allMigrations.map((m) => m.name);
    // Assert each index is real: a misspelled dependency name would otherwise
    // yield -1 and pass the ordering check trivially.
    const at = (name) => {
      const index = names.indexOf(name);
      expect(index, `migration "${name}" must be registered`).toBeGreaterThanOrEqual(0);
      return index;
    };
    const sweepAt = at('provider-models-sweep-non-grok-discovered-once');
    expect(sweepAt).toBeGreaterThan(at('provider-models-add-removed-at'));
    expect(sweepAt).toBeGreaterThan(at('app_settings-create-table'));
    // The sweep degrades emptied tiers in the same transaction, so on an
    // upgraded DB (migrations run before schema.sql is applied) it must land
    // after the tier tables and the session/template/lane/defaults pair columns
    // exist. migratedDb() above applies schema.sql first, so no behavioural
    // test here can catch a bad reorder -- these assertions are the only guard.
    expect(sweepAt).toBeGreaterThan(at('model_tiers-create-tables'));
    expect(sweepAt).toBeGreaterThan(at('sessions-add-resolved_model'));
    expect(sweepAt).toBeGreaterThan(at('model-tiers-provider-pair-columns'));
  });

  it('degrades consumers of a tier whose only member is a swept discovery row', () => {
    // Uses the databaseManager singleton rather than an :memory: handle like
    // the sibling tests: the repositories exercised here (modelTiers,
    // projects, projectDefaults, sessions) are singleton-bound and cannot be
    // pointed at an ad-hoc db.
    const db = databaseManager.get();
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(SWEEP_MARKER);
    insertDiscoveryRow(db, 'xai-default', 'claude-opus-5');
    const tier = modelTiers.create({
      name: 'Swept sole member',
      members: [{ providerId: 'xai-default', modelId: 'claude-opus-5', position: 0 }],
    });
    const tierRef = buildTierRef(tier.id);
    const project = projects.create('Sweep tier consumers', '/tmp/sweep-tier-consumers');
    projectDefaults.upsert(project.id, { model: tierRef, providerId: null });
    const session = sessions.create(project.id, 'Sweep tier session', 'Later', {
      status: 'scheduled', model: tierRef,
    });

    sweepNonGrokDiscoveredModelsOnce(db);

    expect(projectDefaults.getByProjectId(project.id)).toMatchObject({ model: null, providerId: null });
    expect(sessions.getById(session.id)).toMatchObject({ model: null, providerId: null });
    expect(markerExists(db)).toBe(true);
  });

  it('rolls back soft-removal and the marker when degrade throws', () => {
    const db = sweepDb();
    try {
      expect(() => sweepNonGrokDiscoveredModelsOnce(db, {
        degrade: () => { throw new Error('degrade failed'); },
      })).toThrow('degrade failed');
      expect(getModels(db, 'xai-default')).toHaveLength(60);
      expect(markerExists(db)).toBe(false);
    } finally {
      db.close();
    }
  });
});

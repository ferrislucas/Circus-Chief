<template>
  <div
    class="model-selector"
    :data-model="effectiveSelectedModel"
    :data-provider-id="effectiveSelectedProviderId || ''"
  >
    <!--
      Tier badge: shown whenever the BOUND value is a tier ref (F11), based on
      the raw `modelValue` prop rather than `effectiveSelectedModel`. This
      keeps the chip visible even when the tier has been deleted/emptied
      (Fix 8) — `effectiveSelectedModel` falls back to a concrete default
      model for the <select> in that case, but the chip must still surface
      that the underlying binding is a (now-stale) tier reference rather than
      silently presenting as an ordinary concrete-model selection.
    -->
    <span
      v-if="isTierRef(props.modelValue)"
      class="tier-chip"
      :class="{ 'tier-chip--stale': isStaleTierRef }"
      :title="tierChipTitle"
    >Tier: {{ tierChipName }}</span>
    <select
      id="model-select"
      :value="effectiveSelectedKey"
      :disabled="disabled"
      :class="selectClass || 'model-select'"
      @mousedown="refreshTiers"
      @focus="refreshTiers"
      @change="handleModelChange($event)"
    >
      <option
        v-if="allowEmpty"
        value=""
      >
        {{ emptyLabel }}
      </option>
      <option v-if="unavailableConcreteSelection" :value="selectedModel" disabled>
        {{ selectedModel }} (unavailable — choose a replacement)
      </option>
      <!-- Tiers optgroup (shown only when selectable tiers exist, plus a
           disabled stale binding so existing settings remain legible). -->
      <optgroup v-if="tiersWithMembers.length > 0 || isStaleTierRef" label="Model Tiers">
        <option v-if="isStaleTierRef" :value="props.modelValue" disabled>{{ tierChipName }} (unavailable — choose a replacement)</option>
        <option
          v-for="tier in tiersWithMembers"
          :key="`tier::${tier.id}`"
          :value="`tier::${tier.id}`"
        >
          {{ tier.name }}{{ tier.description ? ` — ${tier.description}` : '' }}
        </option>
      </optgroup>

      <optgroup
        v-for="provider in visibleProviders"
        :key="provider.id"
        :label="`${agentLabelFor(provider)} · ${provider.name}`"
        :data-agent-type="agentTypeFor(provider)"
      >
        <option v-if="!provider.models?.length && provider.kind === 'xai'" disabled value="">
          Configure models in provider settings
        </option>
        <option
          v-for="model in provider.models"
          :key="`${provider.id}:${model.id}`"
          :value="optionKey(provider.id, model.modelId)"
          :disabled="model.unavailable === true"
          :data-provider-id="provider.id"
          :data-model-id="model.modelId"
          :data-agent-type="agentTypeFor(provider)"
        >
          {{ optionLabel(provider, model) }}
        </option>
      </optgroup>
    </select>
    <p v-if="showSetupHelp" class="model-setup-help">
      <template v-if="sortedProviders.length === 0">
        No providers are enabled. Enable or configure a provider, or install a supported runtime.
      </template>
      <template v-else>
        No selectable models are available. Discover or configure models for an enabled provider.
      </template>
      <a href="/settings/providers">Provider settings</a>
    </p>
    <span
      v-if="isUnknownModel"
      class="unknown-model-badge"
      :title="unknownModelTitle"
    >unknown model</span>
  </div>
</template>

<script setup>
import { ref, computed, watch, toRef, onMounted } from 'vue';
import { useProvidersStore } from '../stores/providers.js';
import { useTiersStore, isTierRef } from '../stores/tiers.js';
import { optionKey, parseOptionKey } from './modelSelectorOptions.js';
import {
  agentTypeForProvider,
  agentLabelForProvider,
  providerHasSelectableModels,
  resolveDefaultModelPair,
  tierDisplayName,
  tierDisplayTitle,
  tierIsStale,
  tierSupportsProviderKinds,
  withCustomModelsHidden,
  withDisabledModelsHidden,
} from './modelSelectorTiers.js';

const props = defineProps({
  modelValue: {
    type: String,
    default: null,
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  allowEmpty: {
    type: Boolean,
    default: false,
  },
  emptyLabel: {
    type: String,
    default: 'Use system default',
  },
  selectClass: {
    type: String,
    default: '',
  },
  providerId: {
    type: String,
    default: null,
  },
  hideBuiltInDuplicates: {
    type: Boolean,
    default: true,
  },
  // Opt-in flag for pickers rendering an *existing session's* stored model
  // (not drafts, templates, project defaults, or scheduling forms). When
  // true, a disabled OR soft-removed choice matching modelValue/providerId
  // is fetched and merged in so the session keeps showing/using it without
  // an "unknown model" badge, while unrelated pickers never see it
  // (FRD-built-in-model-choices.md §0 historical continuity, Plan Phase 7).
  sessionScoped: {
    type: Boolean,
    default: false,
  },
  // Configuration forms may need to render a previously stored disabled or
  // removed value. Unlike a session-scoped historical value, this entry is
  // read-only: it documents the current setting but cannot be selected for a
  // new configuration.
  preserveCurrentValue: {
    type: Boolean,
    default: false,
  },
  allowedProviderKinds: {
    type: Array,
    default: null,
  },
});

const emit = defineEmits(['update:modelValue', 'model-selected', 'update:providerId']);

const EVT_UPDATE_MODEL_VALUE = 'update:modelValue';
const EVT_UPDATE_PROVIDER_ID = 'update:providerId';
const EVT_MODEL_SELECTED = 'model-selected';

const providersStore = useProvidersStore();
const tiersStore = useTiersStore();

const tiersWithMembers = computed(() => tiersStore.tiers.filter((tier) =>
  tierSupportsProviderKinds(tier, providersStore, props.allowedProviderKinds)
));

const tierChipName = computed(() => {
  if (!isTierRef(props.modelValue)) return '';
  return tierDisplayName(props.modelValue, tiersStore);
});

const isStaleTierRef = computed(() => {
  if (!isTierRef(props.modelValue)) return false;
  return tierIsStale(props.modelValue, tiersStore, tiersWithMembers.value);
});

const tierChipTitle = computed(() => {
  if (!isTierRef(props.modelValue)) return '';
  return tierDisplayTitle(props.modelValue, tiersStore, isStaleTierRef.value);
});

const unknownModelTitle = computed(
  () => `Stored model '${props.modelValue}' is no longer available. Choose a replacement to update it.`
);

const providersHaveModels = computed(() => providersStore.providers.length > 0 &&
    providersStore.providers.some(p => p.models && p.models.length > 0));

const shouldPreserveCurrentValue = computed(() => props.sessionScoped || props.preserveCurrentValue);

const validModelIds = computed(() => {
  const ids = new Set();
  for (const provider of visibleProviders.value) {
    if (provider.models) {
      for (const model of provider.models) {
        ids.add(model.modelId);
      }
    }
  }
  return ids;
});

function isValidModelId(modelId) {
  if (!modelId) return false;
  if (isTierRef(modelId)) {
    // Valid if the tier exists with ≥1 member. Before the tier catalog has
    // loaded, remain permissive so mounting does not produce a false warning.
    const tierId = modelId.slice('tier::'.length);
    return !tiersStore.loaded || tiersWithMembers.value.some((t) => t.id === tierId);
  }
  return validModelIds.value.has(modelId);
}

// The kind → agent mapping lives in modelSelectorTiers.js as the single
// shared rule (agentTypeForProvider / agentLabelForProvider). 'claude-code'
// is the default when `kind` is absent, so legacy providers (pre-Phase-1)
// keep their Claude Code grouping.
const agentTypeFor = agentTypeForProvider;
const agentLabelFor = agentLabelForProvider;

// Sort providers by:
//   1) Agent type: Claude Code first, then Muse, Grok Build, and Codex
//   2) Built-in before custom within the same agent
//   3) Alphabetical by name among custom providers
const AGENT_SORT_ORDER = { 'claude-code': 0, 'muse': 2, 'grok-build': 3, 'codex': 4 };
const sortedProviders = computed(() => {
  const list = [...providersStore.providers].filter(
    (p) => p.enabled !== false && (!props.allowedProviderKinds || props.allowedProviderKinds.includes(p.kind || 'anthropic'))
  );
  list.sort((a, b) => {
    const aType = agentTypeFor(a);
    const bType = agentTypeFor(b);
    const aWeight = AGENT_SORT_ORDER[aType] ?? 99;
    const bWeight = AGENT_SORT_ORDER[bType] ?? 99;
    if (aWeight !== bWeight) return aWeight - bWeight;
    if (a.isBuiltIn !== b.isBuiltIn) {
      return a.isBuiltIn ? -1 : 1;
    }
    return (a.name || '').localeCompare(b.name || '');
  });
  return list;
});

const showSetupHelp = computed(() => !props.allowEmpty
  && (providersStore.loaded || providersStore.providers.length > 0)
  && tiersWithMembers.value.length === 0
  && !sortedProviders.value.some(providerHasSelectableModels));

const visibleProviders = computed(() => {
  const customModelIds = new Set();
  for (const provider of providersStore.providers) {
    if (provider.isBuiltIn || !provider.models) continue;
    for (const model of provider.models) {
      if (model.enabled !== false || resolveModelId(props.modelValue) === model.modelId) {
        customModelIds.add(model.modelId);
      }
    }
  }

  const providers = sortedProviders.value
    .map((provider) => withDisabledModelsHidden(
      provider,
      sessionScopedKeepModelIds(provider),
      props.preserveCurrentValue && !props.sessionScoped,
    ))
    .map((provider) => {
      if (!props.hideBuiltInDuplicates || !provider.isBuiltIn) return provider;
      return withCustomModelsHidden(provider, customModelIds);
    });

  return withHistoricalEntryMerged(providers).filter((provider) => provider.models?.length || provider.kind === 'xai');
});

// ── Session-scoped historical continuity (disabled OR soft-removed) ────
// Disabled-but-not-removed choices are already present in provider.models
// (just filtered by withDisabledModelsHidden above, and un-hidden there when
// they match the current value). Soft-removed choices are excluded from the
// bulk providers payload entirely, so a session-scoped picker fetches that
// one historical row separately and merges it in here.
const historicalEntry = ref(null); // { providerId, model } | null

function hasActiveMatch(modelId, providerId) {
  if (!modelId) return true;
  return providersStore.providers.some((provider) => {
    if (providerId && provider.id !== providerId) return false;
    return (provider.models || []).some((model) => model.modelId === modelId);
  });
}

// Which provider the preserved current value belongs to. Always prefer the
// provider that actually owns the model id (covers disabled OpenAI
// models on a session whose `providerId` was never stored -- e.g. a session
// created via the API with only `model` set), then a built-in model-id
// prefix inference for a soft-removed row not present in the bulk payload.
// Session-scoped pickers fall back to the built-in Anthropic provider only as
// a last resort (legacy tier aliases like 'sonnet' with no owning provider).
// Configuration forms (non-session-scoped) return null in that last-resort
// case instead, since they have no session context to default to.
const currentValueProviderId = computed(() => {
  if (props.providerId) return props.providerId;
  const owningProvider = providersStore.providers.find(providerHasCurrentModel);
  if (owningProvider) return owningProvider.id;
  const inferred = inferredBuiltInProviderId(resolveModelId(props.modelValue));
  if (inferred) return inferred;
  if (!props.sessionScoped) return null;
  return providersStore.providers.find(
    (p) => p.isBuiltIn && agentTypeFor(p) === 'claude-code'
  )?.id || null;
});

function providerHasCurrentModel(provider) {
  return (provider.models || []).some((model) => model.modelId === resolveModelId(props.modelValue));
}

// Older template and schedule records predate provider ids. Built-in model ids
// have stable provider prefixes, so they remain recoverable even after their
// catalog row has been soft-removed. Custom removed rows need an explicit
// provider id and intentionally remain unknown rather than guessing.
function inferredBuiltInProviderId(modelId) {
  if (!modelId) return null;
  const kind = modelId.startsWith('gpt-') ? 'openai'
      : modelId.startsWith('muse-') ? 'meta'
        : modelId.startsWith('claude-') ? 'anthropic'
          : null;
  return providersStore.providers.find((provider) => provider.isBuiltIn && provider.kind === kind)?.id || null;
}

// Disabled rows stay hidden by default. A session can preserve its own current
// choice as selectable; configuration forms explicitly opt in to preserve a
// stored value as a disabled, read-only entry. No unrelated picker sees it.
function sessionScopedKeepModelIds(provider) {
  if (!shouldPreserveCurrentValue.value || provider.id !== currentValueProviderId.value) return new Set();
  return new Set([resolveModelId(props.modelValue)].filter(Boolean));
}

watch(
  () => [shouldPreserveCurrentValue.value, props.modelValue, props.providerId, providersHaveModels.value],
  async () => {
    historicalEntry.value = null;
    if (!shouldPreserveCurrentValue.value || !props.modelValue || !providersHaveModels.value) return;
    if (hasActiveMatch(props.modelValue, props.providerId)) return;

    const targetProviderId = currentValueProviderId.value;
    if (!targetProviderId) return;

    const model = await providersStore.fetchHistoricalModel(targetProviderId, props.modelValue);
    if (model && model.modelId === props.modelValue) {
      historicalEntry.value = { providerId: targetProviderId, model };
    }
  },
  { immediate: true },
);

function withHistoricalEntryMerged(providers) {
  const entry = historicalEntry.value;
  if (!entry) return providers;

  const alreadyPresent = providers.some(
    (provider) => provider.id === entry.providerId && provider.models?.some((model) => model.modelId === entry.model.modelId),
  );
  if (alreadyPresent) return providers;

  const targetIndex = providers.findIndex((provider) => provider.id === entry.providerId);
  if (targetIndex !== -1) {
    return providers.map((provider, index) => (
      index === targetIndex
        ? { ...provider, models: [...(provider.models || []), unavailableHistoricalModel(entry.model)] }
        : provider
    ));
  }

  const sourceProvider = providersStore.providers.find((provider) => provider.id === entry.providerId);
  return sourceProvider
    ? [...providers, { ...sourceProvider, models: [unavailableHistoricalModel(entry.model)] }]
    : providers;
}

function unavailableHistoricalModel(model) {
  return props.preserveCurrentValue && !props.sessionScoped ? { ...model, unavailable: true } : model;
}

const duplicateModelIds = computed(() => {
  const counts = new Map();
  for (const provider of visibleProviders.value) {
    for (const model of provider.models || []) {
      counts.set(model.modelId, (counts.get(model.modelId) || 0) + 1);
    }
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([modelId]) => modelId));
});

// Default resolution is the shared implicit-default policy (FRD 8): one
// usable (model, provider) pair across selector, form, and server — or null,
// which leaves the selection empty for the setup guidance. Never a hardcoded
// Claude literal (AC11).
const defaultModelPair = computed(() => resolveDefaultModelPair(providersStore.providers));

// Track if we've already initialized (to prevent default model from overriding after init)
const hasInitialized = ref(false);

// Fetch providers with models on mount
onMounted(async () => {
  // Fetch if no providers OR if providers exist but don't have models loaded
  const providersFetch = (providersStore.providers.length === 0 || !providersHaveModels.value)
    ? providersStore.fetchProviders()
    : Promise.resolve();

  // Also fetch tiers if not yet loaded
  const tiersFetch = !tiersStore.loaded
    ? tiersStore.fetchTiers()
    : Promise.resolve();

  await Promise.all([providersFetch, tiersFetch]);

  // Don't emit default - let parent component control model selection
  // This prevents overriding project defaults with the component's internal default
  hasInitialized.value = true;
});

// Helper to convert tier names (e.g., 'sonnet') to full model IDs
// This handles legacy/shorthand values that don't match actual option values
function resolveModelId(modelValue) {
  if (!modelValue) return null;

  // Tier refs are always valid as-is — no resolution needed
  if (isTierRef(modelValue)) {
    return modelValue;
  }

  // If it's already a full model ID (contains 'claude-'), use as-is
  if (modelValue.includes('claude-')) {
    return modelValue;
  }

  // It's a tier name like 'sonnet', 'opus', 'haiku' - find matching model
  // (only resolve against an Anthropic built-in; Codex has no tier map)
  const builtIn = providersStore.providers.find(
    (p) => p.isBuiltIn && agentTypeFor(p) === 'claude-code'
  );
  if (builtIn?.models?.length) {
    const match = builtIn.models.find(m => m.tier === modelValue);
    if (match) {
      return match.modelId;
    }
  }

  // Fallback: return as-is (will show empty if no match, but at least we tried)
  return modelValue;
}

// Local state for optimistic UI updates - provides immediate visual feedback
const selectedModel = ref(resolveModelId(props.modelValue));
const selectedProviderId = ref(props.providerId);

// True when the parent supplied a non-empty model id that no longer matches any
// option in the catalog (e.g. a model retired since the value was stored). We
// surface this as a visible badge instead of silently substituting the default,
// so stale config is obvious. Null/empty (unset) is NOT "unknown".
const isUnknownModel = computed(() => {
  if (!providersHaveModels.value) return false;
  if (!props.modelValue) return false;
  // Tier refs get the tier chip plus a disabled select option instead — the
  // unknown-model badge would be a third redundant signal for one state.
  if (isTierRef(resolveModelId(props.modelValue))) return false;
  return !isValidModelId(resolveModelId(props.modelValue));
});

const unavailableConcreteSelection = computed(() => Boolean(
  selectedModel.value && !isTierRef(selectedModel.value)
  && !findVisibleOption(selectedModel.value, props.providerId || selectedProviderId.value)
));

const effectiveSelectedModel = computed(() => {
  // When allowEmpty is true and the value is empty/null, return empty string
  if (props.allowEmpty && (!selectedModel.value || selectedModel.value === '')) return '';
  // Keep a persisted but no-longer-resolvable tier selected in its disabled
  // option. This documents the stale binding without offering it as a new
  // selection or silently displaying an unrelated default model.
  if (isTierRef(selectedModel.value) && isStaleTierRef.value) return selectedModel.value;
  if (selectedModel.value) return selectedModel.value;
  // Fall back to the implicit default pair's model (or stay empty).
  if (defaultModelPair.value?.modelId) {
    return defaultModelPair.value.modelId;
  }
  // Last resort: return whatever we have (will show empty if no options loaded yet)
  return selectedModel.value;
});

const effectiveSelectedProviderId = computed(() => {
  if (!effectiveSelectedModel.value) return null;
  // Tier refs have no concrete provider at selection time
  if (isTierRef(effectiveSelectedModel.value)) return null;
  const option = findVisibleOption(effectiveSelectedModel.value, props.providerId || selectedProviderId.value);
  return option?.provider.id || null;
});

const effectiveSelectedKey = computed(() => {
  if (props.allowEmpty && (!effectiveSelectedModel.value || effectiveSelectedModel.value === '')) {
    return '';
  }
  if (!effectiveSelectedModel.value) return '';
  // Tier refs map directly to the option value (no provider::model encoding needed)
  if (isTierRef(effectiveSelectedModel.value)) {
    return effectiveSelectedModel.value;
  }
  const option = findVisibleOption(effectiveSelectedModel.value, props.providerId || selectedProviderId.value);
  return option ? optionKey(option.provider.id, option.model.modelId) : effectiveSelectedModel.value;
});

// Watch for external changes to keep local selection in sync
const modelValueRef = toRef(props, 'modelValue');
watch(modelValueRef, (newModel) => {
  selectedModel.value = resolveModelId(newModel);
}, { flush: 'sync' });

watch(toRef(props, 'providerId'), (newProviderId) => {
  selectedProviderId.value = newProviderId;
}, { flush: 'sync' });

// Also watch providers - when they load, we may need to resolve tier names
// Use immediate: true to run on mount when providers might already be loaded
watch(() => providersStore.providers, syncSelectionFromProviders, { deep: true, immediate: true });

function syncSelectionFromProviders() {
  // Skip if no models loaded yet - wait for models to be available
  if (!providersHaveModels.value) return;

  // When allowEmpty is true and value is empty/null, treat empty as valid - don't auto-select
  if (props.allowEmpty && (!props.modelValue || props.modelValue === '')) {
    selectedModel.value = '';
    return;
  }

  const resolvedModel = props.modelValue ? resolveModelId(props.modelValue) : null;

  // Tier refs don't need provider resolution — handle them directly.
  if (resolvedModel && isTierRef(resolvedModel)) {
    applyTierRefSelection(resolvedModel);
    return;
  }

  // Check if resolved model is valid (exists as an option)
  if (resolvedModel && isValidModelId(resolvedModel)) {
    applyResolvedModel(resolvedModel);
    return;
  }

  // Non-empty value that doesn't resolve to any current option — e.g. a model
  // id retired from the catalog. Don't silently overwrite the parent's stored
  // value with the default; surface the orphan via the isUnknownModel badge so
  // the staleness is visible in the select and badge.
  if (props.modelValue) {
    selectedModel.value = resolveModelId(props.modelValue);
    return;
  }

  applyDefaultModel();
}

// A tier ref never carries a concrete provider hint, so converge a stale
// parent hint to null (same rule as handleModelChange and
// normalizeModelProviderPair).
function applyTierRefSelection(resolvedModel) {
  if (selectedModel.value !== resolvedModel) {
    selectedModel.value = resolvedModel;
  }
  if (selectedProviderId.value !== null) {
    selectedProviderId.value = null;
  }
  if (props.providerId != null) {
    emit(EVT_UPDATE_PROVIDER_ID, null);
  }
}

function applyResolvedModel(resolvedModel) {
  const resolvedProviderId = findVisibleOption(resolvedModel, props.providerId)?.provider.id || null;
  if (selectedModel.value === resolvedModel) {
    if (selectedProviderId.value !== resolvedProviderId) {
      selectedProviderId.value = resolvedProviderId;
      emit(EVT_UPDATE_PROVIDER_ID, resolvedProviderId);
    }
    return;
  }
  selectedModel.value = resolvedModel;
  selectedProviderId.value = resolvedProviderId;
  // Emit the resolved value back to parent if it changed
  if (resolvedModel !== props.modelValue) {
    emit(EVT_UPDATE_MODEL_VALUE, resolvedModel);
  }
  if (resolvedProviderId !== props.providerId) {
    emit(EVT_UPDATE_PROVIDER_ID, resolvedProviderId);
  }
}

// Apply the implicit default pair: the (model, providerId) pair stays atomic,
// so both halves are emitted together (AC11) — the parent never ends up with
// a model bound to a different (or null) provider than the default's owner.
function applyDefaultModel() {
  const pair = defaultModelPair.value;
  if (!pair?.modelId || selectedModel.value === pair.modelId) return;
  selectedModel.value = pair.modelId;
  const option = findVisibleOption(pair.modelId);
  selectedProviderId.value = option?.provider.id || pair.providerId || null;
  emit(EVT_UPDATE_MODEL_VALUE, pair.modelId);
  if (selectedProviderId.value !== props.providerId) {
    emit(EVT_UPDATE_PROVIDER_ID, selectedProviderId.value);
  }
}

// NOTE: Removed defaultModel watcher - it should not override after initialization
// The default is now only applied once during onMounted (see above)

// Cooldown is process-local and the tiers store has no TTL. Opening the
// native list always refetches so the confirm walks current unhealthy flags.
// The mount-time fetch above still runs only when the store is unloaded.
function refreshTiers() {
  tiersStore.fetchTiers();
}

function handleModelChange(event) {
  const optionValue = event.target.value;

  // Tier ref selected — option value IS the tier ref
  if (optionValue && isTierRef(optionValue)) {
    if (effectiveSelectedModel.value === optionValue) return;

    selectedModel.value = optionValue;
    selectedProviderId.value = null;

    emit(EVT_UPDATE_MODEL_VALUE, optionValue);
    emit(EVT_UPDATE_PROVIDER_ID, null);
    emit(EVT_MODEL_SELECTED, { modelId: optionValue, providerId: null, kind: null, tierId: optionValue.slice('tier::'.length) });
    return;
  }

  const parsed = optionValue ? parseOptionKey(optionValue) : null;
  const metadata = parsed
    ? {
        modelId: parsed.modelId,
        providerId: parsed.providerId,
        kind: providerKindForId(parsed.providerId),
      }
    : { modelId: '', providerId: null, kind: null };
  const modelId = metadata.modelId;

  if (effectiveSelectedModel.value === modelId && effectiveSelectedProviderId.value === metadata.providerId) return;

  // Immediate visual feedback - update UI right away
  selectedModel.value = modelId;
  selectedProviderId.value = metadata.providerId;

  // Emit for v-model (empty string when allowEmpty option is selected)
  emit(EVT_UPDATE_MODEL_VALUE, modelId);
  emit(EVT_UPDATE_PROVIDER_ID, metadata.providerId);
  emit(EVT_MODEL_SELECTED, metadata);
}

function providerKindForId(providerId) {
  if (!providerId) return null;
  const provider = providersStore.providers.find((entry) => entry.id === providerId);
  return provider?.kind || 'anthropic';
}

function findVisibleOption(modelId, providerId = null) {
  if (!modelId) return null;
  for (const provider of visibleProviders.value) {
    if (providerId && provider.id !== providerId) continue;
    const model = provider.models?.find((entry) => entry.modelId === modelId);
    if (model) return { provider, model };
  }
  // If the requested provider is not visible, still select a visible option for
  // the requested model. This can happen when built-in duplicate models are
  // hidden in favor of a custom provider.
  for (const provider of visibleProviders.value) {
    const model = provider.models?.find((entry) => entry.modelId === modelId);
    if (model) return { provider, model };
  }
  return null;
}

function optionLabel(provider, model) {
  const baseLabel = provider.isBuiltIn ? model.displayName : model.modelId;
  const disambiguated = duplicateModelIds.value.has(model.modelId) ? `${baseLabel} (${provider.name})` : baseLabel;
  return model.unavailable ? `${disambiguated} (currently set — unavailable for new selection)` : disambiguated;
}
</script>

<style scoped>
.model-selector {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.model-setup-help {
  flex-basis: 100%;
  color: var(--color-text-soft);
  font-size: 0.75rem;
  line-height: 1.4;
}

.model-setup-help a {
  color: var(--color-primary);
  text-decoration: underline;
}

.unknown-model-badge {
  font-size: 0.6rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-warning, #fbbf24);
  background-color: rgba(251, 191, 36, 0.12);
  border: 1px solid rgba(251, 191, 36, 0.4);
  padding: 0.15rem 0.4rem;
  border-radius: 0.375rem;
  cursor: help;
  white-space: nowrap;
  line-height: 1.4;
}

.model-select {
  appearance: none;
  padding: 0.375rem 2rem 0.375rem 0.5rem;
  font-size: 0.75rem;
  font-weight: 500;
  background-color: var(--color-background);
  border: 1px solid var(--color-border);
  border-radius: 0.375rem;
  color: var(--color-text-soft);
  cursor: pointer;
  transition: all 0.15s;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%239ca3af' d='M1.5 4.5l4.5 4 4.5-4'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 0.5rem center;
  background-size: 12px;
}

.model-select:hover:not(:disabled) {
  border-color: var(--color-border-hover);
  background-color: var(--color-bg-hover);
}

.model-select:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px rgba(6, 182, 212, 0.1);
}

.model-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.model-select option {
  background-color: var(--color-background);
  color: var(--color-text);
}

/* Tier chip badge shown alongside the selector when a tier is bound (F11) */
.tier-chip {
  display: inline-flex;
  align-items: center;
  padding: 0.125rem 0.375rem;
  font-size: 0.6875rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  background-color: rgba(6, 182, 212, 0.15);
  color: #06b6d4;
  border: 1px solid rgba(6, 182, 212, 0.3);
  border-radius: 0.25rem;
  white-space: nowrap;
  cursor: default;
}

/* Stale/deleted tier ref (Fix 8): reuse the warning palette so a tier that no
   longer resolves reads distinctly from a healthy, active tier binding. */
.tier-chip--stale {
  background-color: rgba(251, 191, 36, 0.12);
  color: var(--color-warning, #fbbf24);
  border-color: rgba(251, 191, 36, 0.4);
}
</style>

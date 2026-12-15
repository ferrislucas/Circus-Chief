import { forkSession as sdkForkSession, getSessionMessages as sdkGetSessionMessages } from '@anthropic-ai/claude-agent-sdk';

const REPLAY_LOG_PREFIX = '[NativeFork] Falling back to replay:';
const MAPPING_INCOMPLETE = 'Native transcript mapping was incomplete';

// Native forking silently degrading to replay would be undiagnosable, so every
// fallback path logs safe identifiers (never transcript contents/credentials).
function logFallback(context, reason, error) {
  console.warn(REPLAY_LOG_PREFIX, { ...context, reason, ...(error ? { error } : {}) });
  return { reason };
}

// Pairs the copied transcript against the source prefix positionally; only an
// exact, complete pairing yields assistant ID mappings.
function mapCopiedTranscript(prefix, child) {
  if (child.length !== prefix.length) return { reason: MAPPING_INCOMPLETE };
  const ids = new Set();
  const mapping = {};
  for (let i = 0; i < prefix.length; i++) {
    const old = prefix[i];
    const next = child[i];
    if (!old.uuid || !next.uuid || ids.has(next.uuid) || old.uuid === next.uuid || old.type !== next.type || JSON.stringify(old.message) !== JSON.stringify(next.message)) {
      return { reason: MAPPING_INCOMPLETE };
    }
    ids.add(next.uuid);
    if (old.type === 'assistant') mapping[old.uuid] = next.uuid;
  }
  return { mapping };
}

async function forkAndMap(handle, messageId, directory, env) {
  const source = await env.getSessionMessages(handle, { dir: directory });
  const index = source.findIndex(entry => entry.uuid === messageId && entry.type === 'assistant');
  if (index < 0) return logFallback(env.context, 'The message is not in the current transcript');
  const prefix = source.slice(0, index + 1);
  const result = await env.forkSession(handle, { dir: directory, upToMessageId: messageId });
  if (!result?.sessionId || result.sessionId === handle) return logFallback(env.context, MAPPING_INCOMPLETE);
  const child = await env.getSessionMessages(result.sessionId, { dir: directory });
  const paired = mapCopiedTranscript(prefix, child);
  if (paired.reason) return logFallback(env.context, paired.reason);
  return { handle: result.sessionId, mapping: paired.mapping };
}

// The SDK remaps transcript UUIDs. Only retain IDs when the complete ordered
// transcript can be paired safely; replay is preferable to foreign IDs.
export async function prepareNativeFork({ handle, messageId, directory, getSessionMessages = sdkGetSessionMessages, forkSession = sdkForkSession, timeoutMs = 5000 }) {
  if (!handle) return { reason: 'The source conversation has no agent thread' };
  if (!messageId) return { reason: 'The message has no agent transcript ID' };
  const context = { handle, messageId };
  const env = { context, getSessionMessages, forkSession };
  let timer;
  try {
    return await Promise.race([
      forkAndMap(handle, messageId, directory, env),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(logFallback(context, 'Native forking timed out')), timeoutMs);
      }),
    ]);
  } catch (error) {
    logFallback(context, 'Native forking failed', error?.message || String(error));
    return { reason: 'Native forking failed' };
  } finally {
    clearTimeout(timer);
  }
}

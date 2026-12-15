import { describe, it, expect } from 'vitest';
import {
  REPLAY_FORK_TOOLTIP_BASE,
  REPLAY_FORK_NOTICE,
  NATIVE_FORK_TOAST,
  REPLAY_FORK_TOAST,
  getForkableMessageIds,
  getConversationTabLabel,
  getReplayTooltip,
  groupForksByMessageId,
} from './conversationForkHelpers.js';

const message = (id, role) => ({ id, role });

describe('getForkableMessageIds', () => {
  it('returns an empty set for an empty list', () => {
    expect(getForkableMessageIds([])).toEqual(new Set());
  });

  it('marks the final assistant of a single turn', () => {
    expect(getForkableMessageIds([
      message('u1', 'user'),
      message('a1', 'assistant'),
    ])).toEqual(new Set(['a1']));
  });

  it('excludes intermediate assistants within one turn', () => {
    expect(getForkableMessageIds([
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('a2', 'assistant'),
      message('u2', 'user'),
      message('a3', 'assistant'),
    ])).toEqual(new Set(['a2', 'a3']));
  });

  it('skips system messages when scanning to the next non-system message', () => {
    expect(getForkableMessageIds([
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('s1', 'system'),
      message('a2', 'assistant'),
      message('s2', 'system'),
      message('u2', 'user'),
    ])).toEqual(new Set(['a2']));
  });

  it('includes a trailing assistant message at the end of the conversation', () => {
    expect(getForkableMessageIds([
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
    ])).toEqual(new Set(['a1']));
  });

  it('returns an empty set for user-only or system-only conversations', () => {
    expect(getForkableMessageIds([
      message('u1', 'user'),
      message('u2', 'user'),
    ])).toEqual(new Set());
    expect(getForkableMessageIds([
      message('s1', 'system'),
      message('s2', 'system'),
    ])).toEqual(new Set());
  });
});

describe('getConversationTabLabel', () => {
  const conversation = (over = {}) => ({
    id: 'c1',
    name: null,
    parentConversationId: null,
    ...over,
  });

  it('returns an explicit non-empty name', () => {
    expect(getConversationTabLabel(conversation({ name: 'Experiment' }), 2, [
      conversation(), conversation(), conversation({ name: 'Experiment' }),
    ])).toBe('Experiment');
  });

  it('labels the unnamed original root conversation "Main"', () => {
    const conversations = [
      conversation({ id: 'root', parentConversationId: null }),
      conversation({ id: 'fork', parentConversationId: 'root' }),
    ];
    expect(getConversationTabLabel(conversations[0], 0, conversations)).toBe('Main');
  });

  it('falls back to index 0 when no root conversation exists', () => {
    const conversations = [
      conversation({ id: 'orphan', parentConversationId: 'deleted' }),
      conversation({ id: 'fork', parentConversationId: 'orphan' }),
    ];
    expect(getConversationTabLabel(conversations[0], 0, conversations)).toBe('Main');
  });

  it('labels other unnamed conversations with ordinals', () => {
    const conversations = [
      conversation({ id: 'root' }),
      conversation({ id: 'f1', parentConversationId: 'root' }),
      conversation({ id: 'f2', parentConversationId: 'root' }),
      conversation({ id: 'f3', parentConversationId: 'root', name: 'Named' }),
      conversation({ id: 'f4', parentConversationId: 'root' }),
    ];
    expect(getConversationTabLabel(conversations[1], 1, conversations)).toBe('2nd conversation');
    expect(getConversationTabLabel(conversations[2], 2, conversations)).toBe('3rd conversation');
    expect(getConversationTabLabel(conversations[4], 4, conversations)).toBe('5th conversation');
  });

  it('handles teen and beyond-ten ordinals', () => {
    const conversations = Array.from({ length: 12 }, (_, i) => conversation({ id: `c${i}`, parentConversationId: i === 0 ? null : 'root' }));
    expect(getConversationTabLabel(conversations[10], 10, conversations)).toBe('11th conversation');
    expect(getConversationTabLabel(conversations[11], 11, conversations)).toBe('12th conversation');
    expect(getConversationTabLabel(conversations[3], 3, conversations)).toBe('4th conversation');
  });
});

describe('getReplayTooltip', () => {
  it('returns the base tooltip without a reason', () => {
    expect(getReplayTooltip({ forkMode: 'replay', forkModeReason: null })).toBe(REPLAY_FORK_TOOLTIP_BASE);
  });

  it('appends the fork mode reason when present', () => {
    expect(getReplayTooltip({ forkMode: 'replay', forkModeReason: 'Native forking failed' }))
      .toBe(`${REPLAY_FORK_TOOLTIP_BASE} Native forking failed`);
  });
});

describe('fork/replay copy constants', () => {
  it('pins the FR-28/FR-30 strings', () => {
    expect(REPLAY_FORK_TOOLTIP_BASE).toBe("Continues from a conversation transcript — the agent doesn't have the original tool history.");
    expect(REPLAY_FORK_NOTICE).toBe('Earlier context was reconstructed from the conversation transcript.');
    expect(NATIVE_FORK_TOAST).toBe('Fork created.');
    expect(REPLAY_FORK_TOAST).toBe('Fork created — the agent continues from a transcript.');
  });
});

describe('groupForksByMessageId', () => {
  const root = { id: 'root', name: null, parentConversationId: null, branchFromMessageId: null };
  const forkAt = (id, messageId, over = {}) => ({
    id, name: null, parentConversationId: 'root', branchFromMessageId: messageId, ...over,
  });

  it('ignores conversations without a branch point', () => {
    expect(groupForksByMessageId([root])).toEqual(new Map());
  });

  it('groups forks by branch message id with resolved display names', () => {
    const conversations = [
      root,
      forkAt('f1', 'msg-a'),
      forkAt('f2', 'msg-b', { name: 'Side quest' }),
      forkAt('f3', 'msg-a'),
    ];
    const groups = groupForksByMessageId(conversations);
    expect(groups.size).toBe(2);
    expect(groups.get('msg-a').map((entry) => entry.conversation.id)).toEqual(['f1', 'f3']);
    expect(groups.get('msg-a').map((entry) => entry.name)).toEqual(['2nd conversation', '4th conversation']);
    expect(groups.get('msg-b').map((entry) => entry.name)).toEqual(['Side quest']);
  });

  it('resolves the Main label for a fork of the conversation root entry', () => {
    const conversations = [root, forkAt('f1', 'msg-a')];
    const groups = groupForksByMessageId(conversations);
    expect(groups.get('msg-a')[0].name).toBe('2nd conversation');
  });
});

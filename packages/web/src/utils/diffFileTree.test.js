import { describe, it, expect } from 'vitest';
import { collectDiffEntries, buildDiffFileTree, statusLetter } from './diffFileTree.js';

function file(displayPath, extra = {}) {
  return {
    displayPath,
    oldPath: extra.oldPath || displayPath,
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    additions: 1,
    deletions: 0,
    ...extra,
  };
}

describe('diffFileTree', () => {
  const entries = collectDiffEntries({
    branch: [file('docs/readme.md', { additions: 2, deletions: 1 })],
    staged: [file('src/lib/new.js', { isRenamed: true, oldPath: 'src/old.js', isNew: false })],
    unstaged: [file('src/keep.js')],
    untracked: [file('src/notes/added.txt', { isNew: true, oldPath: '' })],
  });

  it('collects section keys without dropping same-path duplicates', () => {
    const dupes = collectDiffEntries({
      branch: [file('src/keep.js')],
      unstaged: [file('src/keep.js')],
    });
    expect(dupes.map((entry) => entry.key)).toEqual(['branch:src/keep.js', 'unstaged:src/keep.js']);
  });

  it('nests directories ahead of files and sorts names', () => {
    const tree = buildDiffFileTree(entries);
    expect(tree.map((node) => node.name)).toEqual(['docs', 'src']);
    const src = tree[1];
    expect(src.children.map((node) => node.name)).toEqual(['lib', 'notes', 'keep.js']);
    const renamed = src.children.find((node) => node.name === 'lib').children[0];
    expect(renamed.entry).toMatchObject({
      section: 'staged',
      path: 'src/lib/new.js',
      oldPath: 'src/old.js',
      isRenamed: true,
      key: 'staged:src/lib/new.js',
    });
  });

  it('filters by path substring and hides empty directories', () => {
    const tree = buildDiffFileTree(entries, 'NOTES');
    expect(tree).toHaveLength(1);
    expect(tree[0].name).toBe('src');
    expect(tree[0].children[0].name).toBe('notes');
    expect(tree[0].children[0].children[0].entry.path).toBe('src/notes/added.txt');
  });

  it('maps status letters', () => {
    expect(statusLetter({ isNew: true })).toBe('A');
    expect(statusLetter({ isDeleted: true })).toBe('D');
    expect(statusLetter({ isRenamed: true })).toBe('R');
    expect(statusLetter({})).toBe('M');
  });
});

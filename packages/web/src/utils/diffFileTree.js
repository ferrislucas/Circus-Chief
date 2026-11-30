/**
 * Build a GitHub-style tree of changed files from parsed diffs.
 * The tree contains only paths that already appear in a diff section.
 */

const SECTION_ORDER = ['branch', 'staged', 'unstaged', 'untracked'];

function toEntry(section, file) {
  const path = file.displayPath || '';
  return {
    section,
    key: `${section}:${path}`,
    path,
    oldPath: file.oldPath || '',
    isNew: Boolean(file.isNew),
    isDeleted: Boolean(file.isDeleted),
    isRenamed: Boolean(file.isRenamed),
    additions: file.additions || 0,
    deletions: file.deletions || 0,
  };
}

/**
 * @param {{ branch?: object[], staged?: object[], unstaged?: object[], untracked?: object[] }} groups
 */
export function collectDiffEntries(groups) {
  const entries = [];
  for (const section of SECTION_ORDER) {
    const files = groups[section] || [];
    for (const file of files) {
      entries.push(toEntry(section, file));
    }
  }
  return entries;
}

function compareName(a, b) {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

function ensureDir(nodes, name, dirPath) {
  let dir = nodes.find((node) => node.type === 'dir' && node.name === name);
  if (!dir) {
    dir = { type: 'dir', name, path: dirPath, children: [] };
    nodes.push(dir);
  }
  return dir;
}

function insertEntry(root, entry) {
  const parts = entry.path.split('/').filter(Boolean);
  let nodes = root;
  let dirPath = '';
  for (let index = 0; index < parts.length; index += 1) {
    const name = parts[index];
    const isFile = index === parts.length - 1;
    dirPath = dirPath ? `${dirPath}/${name}` : name;
    if (isFile) {
      nodes.push({ type: 'file', name, path: entry.path, entry });
    } else {
      nodes = ensureDir(nodes, name, dirPath).children;
    }
  }
}

function sortNodes(nodes) {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return compareName(a, b);
  });
  for (const node of nodes) {
    if (node.type === 'dir') sortNodes(node.children);
  }
  return nodes;
}

function filterNodes(nodes, query) {
  if (!query) return nodes;
  const needle = query.toLowerCase();
  const result = [];
  for (const node of nodes) {
    if (node.type === 'file') {
      if (node.path.toLowerCase().includes(needle)) result.push(node);
    } else {
      const children = filterNodes(node.children, query);
      if (children.length) result.push({ ...node, children });
    }
  }
  return result;
}

/**
 * @param {ReturnType<typeof toEntry>[]} entries
 * @param {string} [filter]
 */
export function buildDiffFileTree(entries, filter = '') {
  const root = [];
  for (const entry of entries) insertEntry(root, entry);
  return filterNodes(sortNodes(root), filter.trim());
}

export function statusLetter(entry) {
  if (entry.isNew) return 'A';
  if (entry.isDeleted) return 'D';
  if (entry.isRenamed) return 'R';
  return 'M';
}

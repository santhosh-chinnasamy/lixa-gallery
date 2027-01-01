export interface FolderEntryStats {
  frame_count: number;
  file_count: number;
  total_bytes: number;
  pair_count: number;
  heic_count: number;
  updated_at: number;
}

export interface FolderTreeNode {
  name: string;
  path: string;
  children: FolderTreeNode[];
  has_children?: boolean;
  stats?: FolderEntryStats;
}

export interface SubfolderEntry {
  name: string;
  path: string;
  has_children?: boolean;
  stats?: FolderEntryStats;
}

export function normalizeFolderPath(path: string): string {
  const unified = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return unified.length === 0 ? path : unified;
}

function findNode(
  node: FolderTreeNode,
  normalizedPath: string,
): FolderTreeNode | null {
  if (normalizeFolderPath(node.path) === normalizedPath) return node;
  for (const child of node.children) {
    const found = findNode(child, normalizedPath);
    if (found) return found;
  }
  return null;
}

/** Immediate child folders of `currentPath`, or an empty list when unknown. */
export function immediateSubfolders(
  tree: FolderTreeNode | null | undefined,
  currentPath: string | null | undefined,
): SubfolderEntry[] {
  if (!tree || !currentPath) return [];
  const node = findNode(tree, normalizeFolderPath(currentPath));
  if (!node) return [];
  return node.children
    .map((child) => {
      const entry: SubfolderEntry = { name: child.name, path: child.path };
      if (child.stats) entry.stats = child.stats;
      if (child.has_children) entry.has_children = true;
      return entry;
    })
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );
}

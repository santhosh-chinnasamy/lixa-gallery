export function normalizePathForCompare(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return trimmed;

  const slashed = trimmed.replace(/\\/g, '/');
  const isUnc = slashed.startsWith('//');

  let collapsed: string;
  if (isUnc) {
    const rest = slashed.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    collapsed = `//${rest}`;
  } else {
    collapsed = slashed.replace(/\/{2,}/g, '/');
  }

  if (
    collapsed.length > 1 &&
    collapsed.endsWith('/') &&
    collapsed !== '//' &&
    !/^[A-Za-z]:\/$/.test(collapsed)
  ) {
    collapsed = collapsed.replace(/\/+$/, '');
    if (!collapsed) collapsed = '/';
  }

  return collapsed;
}

export function isPathInsideFolder(
  filePath: string,
  folderPath: string,
): boolean {
  if (!filePath.trim() || !folderPath.trim()) return false;

  const file = normalizePathForCompare(filePath);
  const folder = normalizePathForCompare(folderPath);
  if (!file || !folder) return false;

  if (file === folder) return true;
  if (folder.endsWith('/') && file.startsWith(folder)) return true;
  return file.startsWith(`${folder}/`);
}

export function buildBreadcrumbs(
  currentPath: string,
  rootPath: string,
  rootName: string,
): Array<{ name: string; path: string }> {
  if (!currentPath.trim() || !rootPath.trim()) return [];
  if (!isPathInsideFolder(currentPath, rootPath)) return [];

  const separator =
    rootPath.includes('\\') && !rootPath.includes('/') ? '\\' : '/';

  const normalizedRoot = normalizePathForCompare(rootPath);
  const normalizedCurrent = normalizePathForCompare(currentPath);

  let relativePath = '';
  if (normalizedCurrent !== normalizedRoot) {
    relativePath = normalizedRoot.endsWith('/')
      ? normalizedCurrent.slice(normalizedRoot.length)
      : normalizedCurrent.slice(normalizedRoot.length + 1);
  }

  const parts = relativePath.split('/').filter((p) => p !== '');

  const crumbs: Array<{ name: string; path: string }> = [
    { name: rootName, path: rootPath },
  ];

  let buildingPath = normalizedRoot.split('/').join(separator);
  for (const part of parts) {
    if (!buildingPath.endsWith(separator)) buildingPath += separator;
    buildingPath += part;
    crumbs.push({ name: part, path: buildingPath });
  }

  return crumbs;
}

export function folderDisplayName(folderPath: string): string {
  const trimmed = folderPath.trim();
  if (!trimmed) return trimmed;

  const segments = trimmed.split(/[\\/]/);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]) return segments[i];
  }
  return trimmed;
}

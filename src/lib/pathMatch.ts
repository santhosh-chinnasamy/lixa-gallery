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

export function shortenFolderPath(
  fullPath: string,
  options?: { rootPath?: string | null; maxLength?: number },
): string {
  if (!fullPath.trim()) return '';

  const requestedMax = options?.maxLength;
  const maxLength =
    requestedMax !== undefined &&
    Number.isFinite(requestedMax) &&
    requestedMax > 0
      ? Math.floor(requestedMax)
      : 48;

  const normalized = normalizePathForCompare(fullPath.trim());
  if (!normalized) return '';

  const rootPath = options?.rootPath?.trim() ?? '';
  if (rootPath && isPathInsideFolder(normalized, rootPath)) {
    const rootName = folderDisplayName(rootPath);
    const normalizedRoot = normalizePathForCompare(rootPath);
    let relative = '';
    if (normalized !== normalizedRoot) {
      relative = normalizedRoot.endsWith('/')
        ? normalized.slice(normalizedRoot.length)
        : normalized.slice(normalizedRoot.length + 1);
      relative = relative.replace(/^\/+/, '');
    }
    const segments = relative.split('/').filter((part) => part !== '');
    if (segments.length === 0) return rootName;

    const prefix = rootName.endsWith('/') ? rootName : `${rootName}/`;
    const joined = `${prefix}${segments.join('/')}`;
    if (joined.length <= maxLength) return joined;

    const lastTwo = segments.slice(-2).join('/');
    const collapsedTwo = `${prefix}…/${lastTwo}`;
    if (collapsedTwo.length <= maxLength) return collapsedTwo;

    const lastSegment = segments[segments.length - 1];
    return `${prefix}…/${lastSegment}`;
  }

  let shortened = normalized;
  if (/^[A-Za-z]:\//.test(shortened)) {
    shortened = shortened.replace(/^[A-Za-z]:\/Users\/[^/]+/i, '~');
  } else {
    shortened = shortened.replace(/^\/(?:home|Users)\/[^/]+/, '~');
  }

  if (shortened.length <= maxLength) return shortened;

  const segments = shortened.split('/').filter((part) => part !== '');
  if (segments.length === 0) return shortened;
  const lastTwo = segments.slice(-2).join('/');
  const lastSegment = segments[segments.length - 1];

  if (shortened.startsWith('~/')) {
    const collapsedTwo = `~/…/${lastTwo}`;
    if (collapsedTwo.length <= maxLength) return collapsedTwo;
    return `~/…/${lastSegment}`;
  }

  const collapsedTwo = `…/${lastTwo}`;
  if (collapsedTwo.length <= maxLength) return collapsedTwo;
  return `…/${lastSegment}`;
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

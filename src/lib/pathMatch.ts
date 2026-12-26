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

export function folderDisplayName(folderPath: string): string {
  const trimmed = folderPath.trim();
  if (!trimmed) return trimmed;

  const segments = trimmed.split(/[\\/]/);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]) return segments[i];
  }
  return trimmed;
}

export function normalizeRepoPath(raw: string): string | null {
  if (/[\\\u0000-\u001f]/.test(raw) || raw.startsWith('/') || /^[a-z]:/i.test(raw)) return null;
  const parts = raw.split('/').filter((part) => part !== '.' && part !== '');
  if (parts.length === 0 || parts.includes('..')) return null;
  return parts.join('/');
}

export function foldRepoPath(raw: string): string | null {
  return normalizeRepoPath(raw)?.toLowerCase() ?? null;
}

export function repoPathReferences(text: string): string[] {
  const paths = new Set<string>();
  const closing = new Map([[')', '('], [']', '[']]);
  for (const token of text.split(/[\s,;]+/)) {
    let path = token.replace(/^[`'"<\[(]+/, '').replace(/[.`'"<>:!?]+$/, '');
    for (let last = path.slice(-1); closing.has(last); last = path.slice(-1)) {
      const opening = closing.get(last)!;
      if (path.split(last).length <= path.split(opening).length) break;
      path = path.slice(0, -1).replace(/[.`'"<>:!?]+$/, '');
    }
    if (/^\w+:\/\//.test(path)) continue;
    if (/[\\/]/.test(path) || /^[\w.-]+\.[a-z\d]+$/i.test(path)) paths.add(path);
  }
  return [...paths];
}

export function inDir(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

const sharedDirectories = ['src/ui/harness', 'packages/plane1-cockpit-ui', 'src/http', 'src/shared'];

export function isSharedPrimitivePath(raw: string): boolean {
  const path = foldRepoPath(raw);
  return path === null || sharedDirectories.some((directory) => inDir(path, directory)) ||
    /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|tsconfig[^/]*\.json|next\.config\.(?:ts|mjs|js))$/.test(path);
}

export function conflictDomain(raw: string): string {
  const path = foldRepoPath(raw);
  if (path === null) return '*';
  const shared = sharedDirectories.find((directory) => inDir(path, directory));
  if (shared) return shared;
  const parts = path.split('/');
  if (parts.length < 3) return parts.slice(0, -1).join('/') || path;
  if (path.startsWith('app/api/v1/')) return parts.slice(0, 4).join('/');
  if (path.startsWith('src/domain/') || path.startsWith('src/ai/') || path.startsWith('src/ui/')) {
    return parts.slice(0, Math.min(3, parts.length - 1)).join('/');
  }
  return parts.slice(0, 2).join('/');
}

export function domainsOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((a) => right.some((b) => a === '*' || b === '*' || inDir(a, b) || inDir(b, a)));
}

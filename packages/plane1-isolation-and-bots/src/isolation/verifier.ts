import fs from 'node:fs';
import path from 'node:path';
import { extractModuleSpecifiers, type ExtractedImportKind } from './ast-scanner.js';
import {
  DEFAULT_FORBIDDEN_RULES,
  matchForbiddenRule,
  normalizeToPosix,
  type ForbiddenImportRule,
  type IsolationCategory,
} from './rules.js';

export type ViolationKind = ExtractedImportKind | 'package_json_dependency';

export interface PlaneIsolationViolation {
  file: string;
  line: number;
  column: number;
  specifier: string;
  kind: ViolationKind;
  ruleId: string;
  category: IsolationCategory;
  reason: string;
  importChain?: string[];
  formatted: string;
}

export interface PlaneIsolationReport {
  passed: boolean;
  rootDir: string;
  scannedFiles: number;
  scannedPackageJsons: number;
  checkedSpecifiers: number;
  violations: PlaneIsolationViolation[];
}

export interface PlaneIsolationOptions {
  /** Base directory for reporting relative paths and resolving default aliases */
  rootDir: string;
  /** Directories containing Plane 2 source files and package.json manifests */
  scanDirs?: string[];
  /** Explicit entrypoints for transitive import graph traversal */
  entryPoints?: string[];
  /** Additional package.json paths to inspect */
  packageJsonPaths?: string[];
  /** Optional path alias prefixes (e.g. { '@/': 'src/' }) relative to rootDir */
  pathAliases?: Record<string, string>;
  /** Custom or overridden forbidden import rules */
  rules?: readonly ForbiddenImportRule[];
  /** Follow relative and aliased imports transitively across files */
  followTransitive?: boolean;
}

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'out',
  'coverage',
  '.turbo',
]);

const RESOLVE_CANDIDATE_SUFFIXES = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
];

function formatRelative(rootDir: string, absPath: string): string {
  const rel = path.relative(rootDir, absPath);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return normalizeToPosix(rel);
  }
  return normalizeToPosix(absPath);
}

function collectFilesRecursively(
  dir: string,
  sourceFiles: Set<string>,
  packageJsons: Set<string>,
): void {
  if (!fs.existsSync(dir)) return;
  const stat = fs.statSync(dir);
  if (stat.isFile()) {
    if (path.basename(dir) === 'package.json') {
      packageJsons.add(path.resolve(dir));
    } else if (SOURCE_EXTENSIONS.has(path.extname(dir).toLowerCase())) {
      sourceFiles.add(path.resolve(dir));
    }
    return;
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFilesRecursively(path.join(dir, entry.name), sourceFiles, packageJsons);
    } else if (entry.isFile()) {
      const fullPath = path.resolve(dir, entry.name);
      if (entry.name === 'package.json') {
        packageJsons.add(fullPath);
      } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        sourceFiles.add(fullPath);
      }
    }
  }
}

function resolveLocalModule(
  fromFile: string,
  specifier: string,
  rootDir: string,
  pathAliases: Record<string, string>,
): { resolvedPath: string | null; existsOnDisk: boolean } {
  let candidateBase: string | null = null;

  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
    candidateBase = path.resolve(path.dirname(fromFile), specifier);
  } else {
    for (const [aliasPrefix, targetRel] of Object.entries(pathAliases)) {
      if (specifier.startsWith(aliasPrefix)) {
        const rest = specifier.slice(aliasPrefix.length);
        candidateBase = path.resolve(rootDir, targetRel, rest);
        break;
      }
    }
  }

  if (!candidateBase) {
    return { resolvedPath: null, existsOnDisk: false };
  }

  // Handle TypeScript ESM convention where .ts files are imported with .js extension
  const bases = [candidateBase];
  if (candidateBase.endsWith('.js')) {
    bases.push(candidateBase.slice(0, -3) + '.ts', candidateBase.slice(0, -3) + '.tsx');
  } else if (candidateBase.endsWith('.mjs')) {
    bases.push(candidateBase.slice(0, -4) + '.mts');
  } else if (candidateBase.endsWith('.cjs')) {
    bases.push(candidateBase.slice(0, -4) + '.cts');
  }

  for (const base of bases) {
    for (const suffix of RESOLVE_CANDIDATE_SUFFIXES) {
      const probe = base + suffix;
      if (fs.existsSync(probe) && fs.statSync(probe).isFile()) {
        return { resolvedPath: path.resolve(probe), existsOnDisk: true };
      }
    }
  }

  return { resolvedPath: candidateBase, existsOnDisk: false };
}

function findLineNumberInJson(rawText: string, needle: string, startFromIndex = 0): { line: number; nextIndex: number } {
  const escaped = JSON.stringify(needle);
  let idx = rawText.indexOf(escaped, startFromIndex);
  if (idx === -1) {
    idx = rawText.indexOf(needle, startFromIndex);
  }
  if (idx === -1) {
    return { line: 1, nextIndex: startFromIndex };
  }
  let line = 1;
  for (let i = 0; i < idx; i++) {
    if (rawText.charCodeAt(i) === 10) line += 1;
  }
  return { line, nextIndex: idx + Math.max(1, needle.length) };
}

function collectNestedStringValues(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedStringValues(item, out);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      collectNestedStringValues(v, out);
    }
  }
}

export class PlaneIsolationVerifier {
  private readonly rules: readonly ForbiddenImportRule[];

  constructor(rules: readonly ForbiddenImportRule[] = DEFAULT_FORBIDDEN_RULES) {
    this.rules = rules;
  }

  verify(options: PlaneIsolationOptions): PlaneIsolationReport {
    const rootDir = path.resolve(options.rootDir);
    const rules = options.rules ?? this.rules;
    const followTransitive = options.followTransitive ?? true;
    const pathAliases = options.pathAliases ?? { '@/': 'src/' };

    const discoveredSources = new Set<string>();
    const discoveredPackageJsons = new Set<string>();

    for (const scanDir of options.scanDirs ?? []) {
      const absDir = path.isAbsolute(scanDir) ? scanDir : path.resolve(rootDir, scanDir);
      collectFilesRecursively(absDir, discoveredSources, discoveredPackageJsons);
    }

    const entryPointSet = new Set<string>();
    for (const entry of options.entryPoints ?? []) {
      const absEntry = path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(rootDir, entry);
      if (fs.existsSync(absEntry) && fs.statSync(absEntry).isFile()) {
        entryPointSet.add(absEntry);
        discoveredSources.add(absEntry);
      }
    }

    for (const pkgPath of options.packageJsonPaths ?? []) {
      const absPkg = path.isAbsolute(pkgPath) ? path.resolve(pkgPath) : path.resolve(rootDir, pkgPath);
      if (fs.existsSync(absPkg) && fs.statSync(absPkg).isFile()) {
        discoveredPackageJsons.add(absPkg);
      }
    }

    // BFS queue tracks file and the import chain from which it was reached
    const queue: Array<{ file: string; chain: string[] }> = [];
    const visited = new Set<string>();

    for (const entry of entryPointSet) {
      queue.push({ file: entry, chain: [formatRelative(rootDir, entry)] });
      visited.add(entry);
    }
    for (const src of discoveredSources) {
      if (!visited.has(src)) {
        queue.push({ file: src, chain: [formatRelative(rootDir, src)] });
        visited.add(src);
      }
    }

    const violations: PlaneIsolationViolation[] = [];
    const seenViolationKeys = new Set<string>();
    let checkedSpecifiers = 0;

    while (queue.length > 0) {
      const current = queue.shift()!;
      const relFile = formatRelative(rootDir, current.file);
      const sourceText = fs.readFileSync(current.file, 'utf8');
      const extracted = extractModuleSpecifiers(current.file, sourceText);

      for (const item of extracted) {
        checkedSpecifiers += 1;
        const { resolvedPath, existsOnDisk } = resolveLocalModule(
          current.file,
          item.specifier,
          rootDir,
          pathAliases,
        );
        const relResolved = resolvedPath ? formatRelative(rootDir, resolvedPath) : null;
        const matchedRule = matchForbiddenRule(item.specifier, relResolved ?? resolvedPath, rules);

        if (matchedRule) {
          const dedupeKey = `${relFile}:${item.line}:${item.column}:${item.specifier}:${matchedRule.id}`;
          if (!seenViolationKeys.has(dedupeKey)) {
            seenViolationKeys.add(dedupeKey);
            const importChain = current.chain.length > 1 ? [...current.chain, item.specifier] : undefined;
            violations.push({
              file: relFile,
              line: item.line,
              column: item.column,
              specifier: item.specifier,
              kind: item.kind,
              ruleId: matchedRule.id,
              category: matchedRule.category,
              reason: matchedRule.description,
              ...(importChain ? { importChain } : {}),
              formatted: `${relFile}:${item.line} -> ${item.specifier} [${matchedRule.id}] (${item.kind})`,
            });
          }
          continue;
        }

        if (
          followTransitive &&
          existsOnDisk &&
          resolvedPath &&
          SOURCE_EXTENSIONS.has(path.extname(resolvedPath).toLowerCase()) &&
          !visited.has(resolvedPath)
        ) {
          visited.add(resolvedPath);
          queue.push({
            file: resolvedPath,
            chain: [...current.chain, formatRelative(rootDir, resolvedPath)],
          });
        }
      }
    }

    // Scan package.json manifests
    const depSections = [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ] as const;

    for (const pkgPath of discoveredPackageJsons) {
      const relPkg = formatRelative(rootDir, pkgPath);
      const rawText = fs.readFileSync(pkgPath, 'utf8');
      const parsed = JSON.parse(rawText) as Record<string, unknown>;

      for (const section of depSections) {
        const deps = parsed[section];
        if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
        for (const [depName, depSpec] of Object.entries(deps as Record<string, unknown>)) {
          checkedSpecifiers += 1;
          const depSpecStr = typeof depSpec === 'string' ? depSpec : '';
          const rule =
            matchForbiddenRule(depName, null, rules) ??
            (depSpecStr ? matchForbiddenRule(depSpecStr, null, rules) : null);

          if (rule) {
            const { line } = findLineNumberInJson(rawText, depName);
            const formattedSpec = depSpecStr ? `${depName}@${depSpecStr}` : depName;
            const dedupeKey = `${relPkg}:${line}:${formattedSpec}:${rule.id}`;
            if (!seenViolationKeys.has(dedupeKey)) {
              seenViolationKeys.add(dedupeKey);
              violations.push({
                file: relPkg,
                line,
                column: 1,
                specifier: formattedSpec,
                kind: 'package_json_dependency',
                ruleId: rule.id,
                category: rule.category,
                reason: rule.description,
                formatted: `${relPkg}:${line} -> ${formattedSpec} [${rule.id}] (package_json_dependency)`,
              });
            }
          }
        }
      }

      for (const field of ['imports', 'exports', 'workspaces'] as const) {
        if (!(field in parsed)) continue;
        const values: string[] = [];
        collectNestedStringValues(parsed[field], values);
        for (const candidate of values) {
          checkedSpecifiers += 1;
          const rule = matchForbiddenRule(candidate, null, rules);
          if (rule) {
            const { line } = findLineNumberInJson(rawText, candidate);
            const dedupeKey = `${relPkg}:${line}:${candidate}:${rule.id}`;
            if (!seenViolationKeys.has(dedupeKey)) {
              seenViolationKeys.add(dedupeKey);
              violations.push({
                file: relPkg,
                line,
                column: 1,
                specifier: candidate,
                kind: 'package_json_dependency',
                ruleId: rule.id,
                category: rule.category,
                reason: rule.description,
                formatted: `${relPkg}:${line} -> ${candidate} [${rule.id}] (package_json_dependency)`,
              });
            }
          }
        }
      }
    }

    violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);

    return {
      passed: violations.length === 0,
      rootDir: normalizeToPosix(rootDir),
      scannedFiles: visited.size,
      scannedPackageJsons: discoveredPackageJsons.size,
      checkedSpecifiers,
      violations,
    };
  }
}

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  extractModuleSpecifiers,
  UNRESOLVED_MODULE_LOAD_SENTINEL,
  type ExtractedImportKind,
  type ExtractedSpecifier,
} from './ast-scanner.js';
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
  /** Optional explicit tsconfig.json path (overrides auto-discovery of rootDir/tsconfig.json) */
  tsconfigPath?: string;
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
  '.d.ts',
  '.d.mts',
  '.d.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
  '/index.d.ts',
  '/index.d.mts',
  '/index.d.cts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
];

// Reviewed Direction 2/3 targets from the unchanged 4455ce24 sources. The source
// digest and call position prevent a new or changed loader from inheriting a review.
// The empty target list is reserved for the MIP CLI's operator-supplied config module.
const auditedDynamicLoads = new Map<string, {
  digest: string;
  targets: Readonly<Record<string, readonly string[]>>;
}>([
  ['packages/plane1-multi-issue-pipeline/src/cli/mip-cli.ts', {
    digest: '176d264dfd67c7f945d80f1e2b18968c3ac8182f3fbff385e005b78a68a4bc9b',
    targets: { '90:26': ['../default-runtime.js', '../pipeline-service.js'], '115:72': [] },
  }],
  ['scripts/generate-design-tokens.mjs', {
    digest: 'e00e09f4b73f8b26049c95e0e92738b1e13cf32db986d1fbfed2a88c2ba47095',
    targets: { '84:28': ['../contracts/design-tokens.ts'] },
  }],
  ['tests/faults/sw-negatives.test.ts', {
    digest: 'df6f987423abd4d27fcd9602410f6afd4226b0cdf4c5cdfd0cf97a4e7d96909d',
    targets: { '370:35': ['../../src/commands/index.ts', '../../src/dispatch/index.ts', '../../src/ai/metering/index.ts'] },
  }],
  ['tests/isolation/cross-opportunity.test.ts', {
    digest: 'd334dea32019f3f9ccead19ea117090cf076f0dc24c680950535036f0fd2129c',
    targets: { '252:31': ['../../src/policy/index.ts'] },
  }],
  ['tests/support/wb30-fixtures/runtime-loader.ts', {
    digest: 'd971f5644120018a29665f206175ed7ad0ca47007962ffd267e6d0e639847530',
    targets: { '64:29': ['../../../packages/plane1-cockpit-runtime/src/server.ts'] },
  }],
  ['tests/unit/v12/commercial-nft-adapter.test.ts', {
    digest: '962b67bd35e2ef581c70a0b5773e881c5eac4fe02dc7ce181fe1bb6432374135',
    targets: { '40:24': ['../../../scripts/commercial-nft-adapter.mjs'] },
  }],
  ['tests/unit/w1-s3/byos-local-cli-sandbox.test.ts', {
    digest: 'c99c0a15b24664fac250e9b5934847c2c16d6c772b263b26b76fe3650388a5e9',
    targets: {
      '1200:7': ['../../../scripts/start-byos-local.mjs'],
      '1229:7': ['../../../scripts/start-serving.mjs'],
      '3322:7': ['../../../scripts/start-byos-local.mjs'],
    },
  }],
]);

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

interface TsconfigPathMapping {
  readonly baseDir: string;
  readonly baseUrlDir: string | null;
  readonly paths: ReadonlyArray<{
    readonly pattern: string;
    readonly targets: readonly string[];
  }>;
}

function loadTsconfigPathMapping(tsconfigAbsPath: string): TsconfigPathMapping | null {
  if (!fs.existsSync(tsconfigAbsPath) || !fs.statSync(tsconfigAbsPath).isFile()) {
    return null;
  }
  const readResult = ts.readConfigFile(tsconfigAbsPath, ts.sys.readFile);
  if (readResult.error || !readResult.config) {
    return null;
  }
  const configDir = path.dirname(tsconfigAbsPath);
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    configDir,
    undefined,
    tsconfigAbsPath,
  );
  const options = parsed.options;
  const baseUrlDir = options.baseUrl ? path.resolve(configDir, options.baseUrl) : null;
  const pathsBase = baseUrlDir ?? configDir;
  const rawPaths = options.paths ?? {};
  const entries: Array<{ pattern: string; targets: string[] }> = [];

  for (const [pattern, targetList] of Object.entries(rawPaths)) {
    if (!Array.isArray(targetList) || targetList.length === 0) continue;
    entries.push({
      pattern,
      targets: targetList.filter((t): t is string => typeof t === 'string'),
    });
  }

  if (entries.length === 0 && !baseUrlDir) {
    return null;
  }

  return {
    baseDir: pathsBase,
    baseUrlDir,
    paths: entries,
  };
}

function matchTsconfigPathPattern(pattern: string, specifier: string): string | null {
  const starIdx = pattern.indexOf('*');
  if (starIdx === -1) {
    return pattern === specifier ? '' : null;
  }
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  if (
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix) &&
    specifier.length >= prefix.length + suffix.length
  ) {
    return specifier.slice(prefix.length, specifier.length - suffix.length);
  }
  return null;
}

function isInsideRoot(rootDir: string, absPath: string): boolean {
  const rel = path.relative(rootDir, absPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveRealPathOrAncestor(absPath: string): string | null {
  try {
    return fs.realpathSync(absPath);
  } catch {
    // Walk upward to the nearest existing ancestor so symlink trampolines pointing
    // at non-existent leaf files (e.g. `../deskalias/src/missing`) are still resolved.
    const trailingSegments: string[] = [];
    let current = path.resolve(absPath);
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      trailingSegments.unshift(path.basename(current));
      current = parent;
      if (fs.existsSync(current)) {
        try {
          const realAncestor = fs.realpathSync(current);
          return path.join(realAncestor, ...trailingSegments);
        } catch {
          return null;
        }
      }
    }
  }
}

function probeCandidateOnDisk(candidateBase: string): {
  resolvedPath: string;
  realPath: string | null;
  existsOnDisk: boolean;
} {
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
        const resolvedPath = path.resolve(probe);
        const realPath = resolveRealPathOrAncestor(resolvedPath);
        return { resolvedPath, realPath, existsOnDisk: true };
      }
    }
  }

  const resolvedPath = path.resolve(candidateBase);
  return {
    resolvedPath,
    realPath: resolveRealPathOrAncestor(resolvedPath),
    existsOnDisk: false,
  };
}

function resolveLocalModules(
  fromFile: string,
  specifier: string,
  rootDir: string,
  pathAliases: Record<string, string>,
  tsconfigMappings: readonly TsconfigPathMapping[],
  fileReference: boolean,
): Array<{ resolvedPath: string; realPath: string | null; existsOnDisk: boolean }> {
  const candidates: string[] = [];

  if (fileReference) {
    candidates.push(path.resolve(path.dirname(fromFile), normalizeToPosix(specifier)));
  } else if (
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier === '.' ||
    specifier === '..'
  ) {
    candidates.push(path.resolve(path.dirname(fromFile), specifier));
  } else {
    // 1. Check tsconfig compilerOptions.paths and baseUrl mappings
    for (const mapping of tsconfigMappings) {
      for (const entry of mapping.paths) {
        const matchedStar = matchTsconfigPathPattern(entry.pattern, specifier);
        if (matchedStar !== null) {
          for (const target of entry.targets) {
            const expanded = target.includes('*')
              ? target.replace('*', matchedStar)
              : target;
            candidates.push(path.resolve(mapping.baseDir, expanded));
          }
        }
      }
      if (mapping.baseUrlDir && !specifier.startsWith('/')) {
        const baseCandidate = path.resolve(mapping.baseUrlDir, specifier);
        const probed = probeCandidateOnDisk(baseCandidate);
        if (probed.existsOnDisk) {
          candidates.push(baseCandidate);
        }
      }
    }

    // 2. Fallback to explicit pathAliases (e.g. { '@/': 'src/' })
    for (const [aliasPrefix, targetRel] of Object.entries(pathAliases)) {
      if (specifier.startsWith(aliasPrefix)) {
        const rest = specifier.slice(aliasPrefix.length);
        candidates.push(path.resolve(rootDir, targetRel, rest));
      }
    }
  }

  const deduped = [...new Set(candidates)];
  return deduped.map((base) => probeCandidateOnDisk(base));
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
    const realRootDir = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : rootDir;
    const rules = options.rules ?? this.rules;
    const isReverseOrNonDesktop = !rules.some((rule) => rule.id === 'R4-01-PLANE1-PKG') && rules.some((rule) =>
      rule.id === 'R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS' || rule.id === 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    );
    const followTransitive = options.followTransitive ?? true;
    const pathAliases = options.pathAliases ?? { '@/': 'src/' };

    // Load tsconfig.json compilerOptions.paths & baseUrl automatically (or explicit override)
    const tsconfigCandidates = new Set<string>();
    if (options.tsconfigPath) {
      const absTs = path.isAbsolute(options.tsconfigPath)
        ? path.resolve(options.tsconfigPath)
        : path.resolve(rootDir, options.tsconfigPath);
      tsconfigCandidates.add(absTs);
    } else {
      tsconfigCandidates.add(path.join(rootDir, 'tsconfig.json'));
      for (const scanDir of options.scanDirs ?? []) {
        const absDir = path.isAbsolute(scanDir) ? scanDir : path.resolve(rootDir, scanDir);
        tsconfigCandidates.add(path.join(absDir, 'tsconfig.json'));
      }
    }
    const tsconfigMappings: TsconfigPathMapping[] = [];
    for (const tsPath of tsconfigCandidates) {
      const loaded = loadTsconfigPathMapping(tsPath);
      if (loaded) {
        tsconfigMappings.push(loaded);
      }
    }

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
      const canonical = resolveRealPathOrAncestor(entry) ?? entry;
      queue.push({ file: entry, chain: [formatRelative(rootDir, entry)] });
      visited.add(entry);
      visited.add(canonical);
    }
    for (const src of discoveredSources) {
      const canonical = resolveRealPathOrAncestor(src) ?? src;
      if (!visited.has(src) && !visited.has(canonical)) {
        queue.push({ file: src, chain: [formatRelative(rootDir, src)] });
        visited.add(src);
        visited.add(canonical);
      }
    }

    const violations: PlaneIsolationViolation[] = [];
    const seenViolationKeys = new Set<string>();
    let checkedSpecifiers = 0;

    let scannedFilesCount = 0;
    const processedFiles = new Set<string>();

    while (queue.length > 0) {
      const current = queue.shift()!;
      const canonicalCurrent = resolveRealPathOrAncestor(current.file) ?? current.file;
      if (processedFiles.has(canonicalCurrent)) continue;
      processedFiles.add(canonicalCurrent);
      scannedFilesCount += 1;
      const relFile = isInsideRoot(rootDir, current.file)
        ? formatRelative(rootDir, current.file)
        : formatRelative(realRootDir, current.file);
      const sourceText = fs.readFileSync(current.file, 'utf8');
      const reviewed = isReverseOrNonDesktop && formatRelative(realRootDir, canonicalCurrent) === relFile
        ? auditedDynamicLoads.get(relFile)
        : undefined;
      const targets = reviewed && createHash('sha256').update(sourceText).digest('hex') === reviewed.digest
        ? reviewed.targets
        : undefined;
      const extracted = extractModuleSpecifiers(current.file, sourceText).flatMap<ExtractedSpecifier>((item) => {
        const known = item.kind === 'dynamic_import' && item.specifier === UNRESOLVED_MODULE_LOAD_SENTINEL
          ? targets?.[`${item.line}:${item.column}`]
          : undefined;
        return known === undefined ? [item] : known.map((specifier) => ({
          kind: item.kind, line: item.line, column: item.column, specifier,
        }));
      });

      for (const item of extracted) {
        checkedSpecifiers += 1;
        const resolvedList = resolveLocalModules(
          current.file,
          item.specifier,
          rootDir,
          pathAliases,
          tsconfigMappings,
          item.fileReference === true,
        );

        let matchedRule = matchForbiddenRule(item.specifier, null, rules);
        let escapedTarget: string | null = null;
        if (!matchedRule) {
          for (const candidate of resolvedList) {
            const relResolved = formatRelative(rootDir, candidate.resolvedPath);
            matchedRule = matchForbiddenRule(item.specifier, relResolved, rules);
            if (matchedRule) break;

            if (candidate.realPath !== null) {
              if (!isInsideRoot(realRootDir, candidate.realPath)) {
                escapedTarget = normalizeToPosix(candidate.realPath);
                break;
              }
              const relReal = formatRelative(realRootDir, candidate.realPath);
              matchedRule = matchForbiddenRule(item.specifier, relReal, rules);
              if (matchedRule) break;
            }
          }
        }

        if (!matchedRule && escapedTarget === null && item.unresolved) {
          matchedRule = matchForbiddenRule(UNRESOLVED_MODULE_LOAD_SENTINEL, null, rules);
        }
        if (matchedRule || escapedTarget !== null) {
          const ruleId = matchedRule ? matchedRule.id : 'R4-01-SYMLINK-ESCAPE';
          const category = matchedRule ? matchedRule.category : 'symlink_escape';
          const reason = matchedRule
            ? matchedRule.description
            : `Import resolves via symlink outside repository root (${escapedTarget})`;
          const dedupeKey = `${relFile}:${item.line}:${item.column}:${item.specifier}:${ruleId}`;
          if (!seenViolationKeys.has(dedupeKey)) {
            seenViolationKeys.add(dedupeKey);
            const importChain = current.chain.length > 1 ? [...current.chain, item.specifier] : undefined;
            violations.push({
              file: relFile,
              line: item.line,
              column: item.column,
              specifier: item.specifier,
              kind: item.kind,
              ruleId,
              category,
              reason,
              ...(importChain ? { importChain } : {}),
              formatted: `${relFile}:${item.line} -> ${item.specifier} [${ruleId}] (${item.kind})`,
            });
          }
          continue;
        }

        if (followTransitive) {
          for (const candidate of resolvedList) {
            const nextFile = candidate.realPath ?? candidate.resolvedPath;
            if (
              candidate.existsOnDisk &&
              isInsideRoot(realRootDir, nextFile) &&
              SOURCE_EXTENSIONS.has(path.extname(nextFile).toLowerCase()) &&
              !visited.has(candidate.resolvedPath) &&
              !visited.has(nextFile)
            ) {
              visited.add(candidate.resolvedPath);
              visited.add(nextFile);
              queue.push({
                file: nextFile,
                chain: [...current.chain, formatRelative(realRootDir, nextFile)],
              });
            }
          }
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
      scannedFiles: scannedFilesCount,
      scannedPackageJsons: discoveredPackageJsons.size,
      checkedSpecifiers,
      violations,
    };
  }
}

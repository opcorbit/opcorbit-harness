import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const coreDocs = [
  ['BETS.md', ''],
  ['docs/engineering-os/README.md', 'docs/engineering-os'],
  ['docs/engineering-os/lanes.md', 'docs/engineering-os'],
  ['docs/engineering-os/seven-principles.md', 'docs/engineering-os'],
  ['work/_templates/intent.md', 'work/_templates'],
  ['work/_templates/spec.md', 'work/_templates'],
];

const scanRoots = [
  'BETS.md',
  'AGENTS.md',
  'docs/engineering-os',
  'work',
  'features/ai-os-proto',
  'app/cockpit/proto-ai-os',
];

const intentSections = [
  ['Why', /^why(?:\s*(?:&|\/)\s*\S.*)?$/],
  ['Outcome', /^outcome(?:\s*(?:&|\/)\s*\S.*)?$/],
  ['Non-goals', /^non-goals(?:\s*(?:&|\/)\s*\S.*)?$/],
  ['Constraints', /^constraints(?:\s*(?:&|\/)\s*\S.*)?$/],
  ['Three Elemental Skills', /^three elemental skills(?:\s*(?:&|\/)\s*\S.*)?$/],
];
const policyHeading = '## 0. Policy Conflicts & Areas of Concern';
const tableDdl = /\b(?:create(?:\s+(?:temporary|temp|unlogged|or\s+replace))?|alter|drop|truncate)\s+table\b/gi;
const blockedStatus = /\bStatus\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*BLOCKED\b/i;
const leakPatterns = [
  [/\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Z]:\\{1,2}Users\\{1,2}/i, 'Local absolute path'],
  [/(?<![A-Za-z0-9_])(?:sk-|ghp_|xoxb-)|BEGIN[ \t]+PRIVATE[ \t]+KEY/, 'Private credential prefix'],
];

function physicalLines(content) {
  const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function markdownHeadings(lines) {
  const headings = [];
  let fence;
  let inComment = false;

  for (const [index, line] of lines.entries()) {
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) {
        fence = undefined;
      }
      continue;
    }

    const commentEnd = inComment ? line.indexOf('-->') : -1;
    if (inComment && commentEnd === -1) continue;
    const text = line.slice(commentEnd === -1 ? 0 : commentEnd + 3);
    const uncommented = text.replace(/<!--.*?-->/g, '');
    const commentStart = uncommented.indexOf('<!--');
    inComment = commentStart !== -1;
    const visible = inComment ? uncommented.slice(0, commentStart) : uncommented;
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(visible);
    if (opening) {
      fence = opening[1];
      continue;
    }

    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*(?:[ \t]+#+)?$/.exec(visible);
    if (heading) {
      const title = heading[2].trim();
      const label = title.replace(/^\d+[.)][ \t]+/, '').toLowerCase();
      headings.push({ markdown: `${heading[1]} ${title}`, label, line: index + 1 });
    }
  }

  return headings;
}

function insideRoot(root, target) {
  const path = relative(root, target);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function report(rule, reason, violations) {
  return {
    rule,
    status: violations.length ? 'FAIL' : 'PASS',
    reason: violations.length ? `${violations.length} violation(s)` : reason,
    violations,
  };
}

function issue(file, line, message) {
  return { file, line, message };
}

function readDocument(root, file, violations) {
  try {
    const path = realpathSync.native(join(root, file));
    if (!insideRoot(root, path) || !statSync(path).isFile()) {
      violations.push(issue(file, null, 'Expected a regular file within the repository'));
      return undefined;
    }
    return readFileSync(path, 'utf8');
  } catch (error) {
    const message = error.code === 'ENOENT' ? 'Required document is missing'
      : `Cannot read document (${error.code ?? 'unknown error'})`;
    violations.push(issue(file, null, message));
    return undefined;
  }
}

function checkAgents(root) {
  const violations = [];
  const agents = readDocument(root, 'AGENTS.md', violations);
  const claude = readDocument(root, 'CLAUDE.md', violations);
  if (agents !== undefined) {
    const lines = physicalLines(agents);
    if (!agents.trim()) violations.push(issue('AGENTS.md', 1, 'Repository map is empty'));
    if (lines.length > 150) {
      violations.push(issue('AGENTS.md', 151, `${lines.length} lines exceed the 150-line limit`));
    }
    if (claude !== undefined && claude !== agents) {
      let offset = 0;
      while (agents[offset] === claude[offset]) offset++;
      const line = agents.slice(0, offset).split(/\r\n|\n|\r/).length;
      violations.push(issue('CLAUDE.md', line, 'Contents must match AGENTS.md'));
    }
  }
  return report('agents-thin-map', 'AGENTS.md fits within 150 lines and CLAUDE.md matches', violations);
}

function checkCoreDocs(root, allowMissingDocs) {
  const violations = [];
  let skipped = 0;
  for (const [file, directory] of coreDocs) {
    try {
      if (allowMissingDocs && !lstatSync(join(root, directory || file), { throwIfNoEntry: false })) {
        skipped++;
        continue;
      }
      readDocument(root, file, violations);
    } catch (error) {
      violations.push(issue(file, null, `Cannot resolve document (${error.code ?? 'unknown error'})`));
    }
  }
  const reason = skipped ? `Present governance documents verified (${skipped} allowed to be absent)`
    : 'All six governance documents exist';
  return report('core-docs', reason, violations);
}

function workDirectories(root, violations) {
  const path = join(root, 'work');
  try {
    const entries = lstatSync(path, { throwIfNoEntry: false });
    if (!entries) return [];
    if (!entries.isDirectory()) {
      violations.push(issue('work', null, 'Expected a directory for work lanes'));
      return [];
    }
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '_templates')
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    violations.push(issue('work', null, `Cannot list work lanes (${error.code ?? 'unknown error'})`));
    return [];
  }
}

function checkWork(root) {
  const intentViolations = [];
  const specViolations = [];
  const lanes = workDirectories(root, intentViolations);

  for (const slug of lanes) {
    const intentFile = `work/${slug}/intent.md`;
    const intent = readDocument(root, intentFile, intentViolations);
    if (intent !== undefined) {
      const lines = physicalLines(intent);
      const headings = markdownHeadings(lines);
      if (lines.length > 80) {
        intentViolations.push(issue(intentFile, 81, `${lines.length} lines exceed the 80-line limit`));
      }
      for (const [section, pattern] of intentSections) {
        if (!headings.some(({ label }) => pattern.test(label))) {
          intentViolations.push(issue(intentFile, null, `Missing ${section} heading`));
        }
      }

      const normalized = lines.join('\n');
      for (const match of normalized.matchAll(tableDdl)) {
        const line = normalized.slice(0, match.index).split('\n').length;
        intentViolations.push(issue(intentFile, line, 'SQL table implementation belongs outside intent'));
      }
    }

    const specFile = `work/${slug}/spec.md`;
    const spec = readDocument(root, specFile, specViolations);
    if (spec !== undefined) {
      const lines = physicalLines(spec);
      const headings = markdownHeadings(lines);
      const policyHeadings = headings.filter(({ markdown }) => markdown === policyHeading);
      if (!policyHeadings.some(({ line }) => line <= 40)) {
        specViolations.push(issue(specFile, policyHeadings[0]?.line ?? null,
          `Required in the first 40 lines: ${policyHeading}`));
      }
      if (!headings.some(({ label }) => /^(?:executable\s+)?(?:evals|verification|evals\s*(?:\/|&)\s*verification)$/.test(label))) {
        specViolations.push(issue(specFile, null, 'Missing Evals or Verification heading'));
      }
      lines.forEach((line, index) => {
        if (blockedStatus.test(line)) {
          specViolations.push(issue(specFile, index + 1, 'Status: BLOCKED — unresolved policy conflict'));
        }
      });
    }
  }

  return [
    report('intent-structure', `Verified ${lanes.length} work lane intent document(s)`, intentViolations),
    report('spec-structure', `Verified ${lanes.length} work lane spec document(s)`, specViolations),
  ];
}

function checkLeaks(root, privateIdentifiers) {
  const violations = [];
  const identifiers = privateIdentifiers.map((identifier) => identifier.toLowerCase());
  let files = 0;

  function scanContent(file, content) {
    physicalLines(content).forEach((line, index) => {
      for (const [pattern, message] of leakPatterns) {
        if (pattern.test(line)) violations.push(issue(file, index + 1, message));
      }
      const folded = identifiers.length ? line.toLowerCase() : '';
      if (identifiers.some((identifier) => folded.includes(identifier))) {
        violations.push(issue(file, index + 1, 'Private external business identifier'));
      }
    });
  }

  function scanLink(file, path) {
    // Git publishes the target text. An in-repo file reachable from this scope is also checked.
    scanContent(file, readlinkSync(path, 'utf8'));
    try {
      const target = realpathSync.native(path);
      if (insideRoot(root, target) && statSync(target).isFile()) {
        scanContent(file, readFileSync(target, 'utf8'));
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    }
  }

  function visit(file) {
    const path = join(root, file);
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return;
      if (entry.isDirectory()) {
        for (const name of readdirSync(path).sort()) visit(`${file}/${name}`);
        return;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        violations.push(issue(file, null, 'Expected a regular file or a symbolic link'));
        return;
      }

      files++;
      if (entry.isSymbolicLink()) scanLink(file, path);
      else scanContent(file, readFileSync(path, 'utf8'));
    } catch (error) {
      violations.push(issue(file, null, `Cannot scan path (${error.code ?? 'unknown error'})`));
    }
  }

  for (const file of scanRoots) {
    try {
      const parent = realpathSync.native(dirname(join(root, file)));
      if (insideRoot(root, parent)) visit(file);
      else violations.push(issue(file, null, 'Scan path resolves outside the repository'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        violations.push(issue(file, null, `Cannot resolve scan path (${error.code ?? 'unknown error'})`));
      }
    }
  }
  return report('public-repo-leaks', `Scanned ${files} file(s) and symbolic link(s)`, violations);
}

function isIdentifierList(identifiers) {
  return Array.isArray(identifiers) &&
    identifiers.every((identifier) => typeof identifier === 'string' && identifier.trim());
}

/**
 * Reads one repository tree and returns deterministic, repository-relative diagnostics.
 * It does not mutate the tree, read process configuration, or print output.
 */
export function runEngineeringOsCheck({ rootDir, allowMissingDocs = false, privateIdentifiers = [] }) {
  const root = realpathSync.native(rootDir);
  if (!statSync(root).isDirectory()) throw new Error('Check root must be a directory');
  if (!isIdentifierList(privateIdentifiers)) {
    throw new TypeError('Private identifiers must be a JSON array of nonempty strings');
  }

  const checks = [
    checkAgents(root),
    checkCoreDocs(root, allowMissingDocs),
    ...checkWork(root),
    checkLeaks(root, privateIdentifiers),
  ];
  const errorCount = checks.reduce((total, check) => total + check.violations.length, 0);
  return { ok: errorCount === 0, errorCount, checks };
}

function main(args) {
  const options = { rootDir: process.cwd() };
  let json = false;
  try {
    for (let index = 0; index < args.length; index++) {
      switch (args[index]) {
        case '--root':
          if (!args[index + 1] || args[index + 1].startsWith('--')) {
            throw new Error('--root requires a directory');
          }
          options.rootDir = resolve(args[++index]);
          break;
        case '--json':
          json = true;
          break;
        case '--allow-missing-docs':
          options.allowMissingDocs = true;
          break;
        default:
          throw new Error('Usage: node scripts/check-engineering-os.mjs [--root <dir>] [--json] [--allow-missing-docs]');
      }
    }

    const configured = process.env.ENGINEERING_OS_PRIVATE_IDENTIFIERS;
    if (configured !== undefined) {
      try {
        options.privateIdentifiers = JSON.parse(configured);
      } catch {
        options.privateIdentifiers = null;
      }
      if (!isIdentifierList(options.privateIdentifiers)) {
        throw new Error('ENGINEERING_OS_PRIVATE_IDENTIFIERS must be a JSON array of nonempty strings');
      }
    }

    const result = runEngineeringOsCheck(options);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const { rule, status, reason, violations } of result.checks) {
        console.log(`${status} ${rule} — ${reason}`);
        for (const { file, line, message } of violations) {
          console.log(`  ${file}${line === null ? '' : `:${line}`} — ${message}`);
        }
      }
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(`FAIL engineering-os — ${error.code ?? error.message}`);
    process.exitCode = 1;
  }
}

const invokedDirectly = import.meta.main ??
  (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]));
if (invokedDirectly) {
  main(process.argv.slice(2));
}

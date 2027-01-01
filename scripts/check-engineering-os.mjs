import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const coreDocs = [
  ['BETS.md', ''],
  ['docs/engineering-os.md', ''],
  ['work/_templates/intent.md', 'work/_templates'],
  ['work/_templates/spec.md', 'work/_templates'],
];

const scanRoots = [
  'BETS.md',
  'AGENTS.md',
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'docs',
  'work',
  'app/cockpit/proto-ai-os',
];

const markdownSkipDirs = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'out',
  'coverage',
  'target',
  'build',
]);
const externalSchemeRegex = /^(?:https?:|mailto:|tel:|data:|javascript:)/i;
const refDefRegex = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;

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
const clockIgnoredDirs = new Set(['node_modules', '.next', 'dist', 'coverage', '.git']);
const clockCodeExts = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const clockScanExts = new Set([...clockCodeExts, '.json']);
const expiryFieldNames = new Set([
  'expiresAt',
  'grantExpiresAt',
  'expires_at',
  'grant_expires_at',
  'leaseExpiresAt',
  'lease_expires_at',
  'validUntil',
  'valid_until',
]);
const isoDateLiteralRegex = /^(\d{4})-\d{2}-\d{2}(?:[T ][\d:.+-Z]+)?$/;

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
      headings.push({ markdown: `${heading[1]} ${title}`, title, label, line: index + 1 });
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
    if (lines.length > 80) {
      violations.push(issue('AGENTS.md', 81, `${lines.length} lines exceed the 80-line limit`));
    }
    if (claude !== undefined && claude !== agents) {
      let offset = 0;
      while (agents[offset] === claude[offset]) offset++;
      const line = agents.slice(0, offset).split(/\r\n|\n|\r/).length;
      violations.push(issue('CLAUDE.md', line, 'Contents must match AGENTS.md'));
    }
  }
  return report('agents-thin-map', 'AGENTS.md fits within 80 lines and CLAUDE.md matches', violations);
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
    : 'All four governance documents exist';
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

function scriptKindForExt(ext) {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.ts':
      return ts.ScriptKind.TS;
    default:
      return ts.ScriptKind.JS;
  }
}

function unwrapExpression(expr) {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function matchIsoStringNode(node) {
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) {
    return null;
  }
  const match = isoDateLiteralRegex.exec(node.text.trim());
  if (!match) return null;
  return { literal: node.text, year: Number(match[1]) };
}

function extractHardcodedIsoLiteral(expr) {
  const e = unwrapExpression(expr);
  const direct = matchIsoStringNode(e);
  if (direct) return direct;

  // `new Date('2026-12-31T00:00:00.000Z')`
  if (
    ts.isNewExpression(e) &&
    ts.isIdentifier(e.expression) &&
    e.expression.text === 'Date' &&
    e.arguments?.length === 1
  ) {
    return matchIsoStringNode(unwrapExpression(e.arguments[0]));
  }

  // `Date.parse('2026-12-31T00:00:00.000Z')`
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    ts.isIdentifier(e.expression.expression) &&
    e.expression.expression.text === 'Date' &&
    e.expression.name.text === 'parse' &&
    e.arguments.length === 1
  ) {
    return matchIsoStringNode(unwrapExpression(e.arguments[0]));
  }

  // `new Date('2026-12-31T00:00:00.000Z').toISOString()` / `.getTime()` / `.valueOf()`
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    (e.expression.name.text === 'toISOString' ||
      e.expression.name.text === 'getTime' ||
      e.expression.name.text === 'valueOf') &&
    e.arguments.length === 0
  ) {
    return extractHardcodedIsoLiteral(e.expression.expression);
  }

  return null;
}

function propertyNameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function assignmentTargetField(leftNode) {
  const left = unwrapExpression(leftNode);
  if (ts.isIdentifier(left)) return left.text;
  if (ts.isPropertyAccessExpression(left)) return left.name.text;
  if (ts.isElementAccessExpression(left) && left.argumentExpression) {
    const arg = unwrapExpression(left.argumentExpression);
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      return arg.text;
    }
  }
  return null;
}

function rootCalleeName(expr) {
  let current = unwrapExpression(expr);
  while (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
    if (ts.isCallExpression(current)) {
      current = unwrapExpression(current.expression);
    } else {
      current = unwrapExpression(current.expression);
    }
  }
  return ts.isIdentifier(current) ? current.text : null;
}

function classifyClockCall(callExpr) {
  const callee = unwrapExpression(callExpr.expression);
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const method = callee.name.text;
  const root = rootCalleeName(callee.expression);
  if (root !== 'vi' && root !== 'jest') return null;

  if (method === 'useFakeTimers') {
    let fakesDate = true;
    let pinsNow = false;
    const firstArg = callExpr.arguments[0] ? unwrapExpression(callExpr.arguments[0]) : null;
    if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
      for (const prop of firstArg.properties) {
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) {
          continue;
        }
        const propName = propertyNameText(prop.name);
        if (propName === 'now') {
          pinsNow = true;
        } else if (propName === 'toFake' && ts.isPropertyAssignment(prop)) {
          const val = unwrapExpression(prop.initializer);
          if (ts.isArrayLiteralExpression(val)) {
            let hasSpread = false;
            let includesDate = false;
            for (const elem of val.elements) {
              if (ts.isSpreadElement(elem)) {
                hasSpread = true;
              } else {
                const unwrapped = unwrapExpression(elem);
                if (
                  (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) &&
                  unwrapped.text === 'Date'
                ) {
                  includesDate = true;
                }
              }
            }
            if (!hasSpread && !includesDate) {
              fakesDate = false;
            }
          }
        }
      }
    }
    return { kind: 'useFakeTimers', fakesDate, pinsNow: fakesDate && pinsNow };
  }
  if (method === 'setSystemTime') {
    return { kind: 'setSystemTime' };
  }
  if (method === 'useRealTimers') {
    return { kind: 'useRealTimers' };
  }
  return null;
}

function cloneClockState(state) {
  return state ? { fakeTimers: state.fakeTimers, systemTime: state.systemTime } : null;
}

function joinClockStates(states) {
  const reachable = states.filter((s) => s !== null && s !== undefined);
  if (reachable.length === 0) {
    return null;
  }
  return {
    fakeTimers: reachable.every((s) => s.fakeTimers),
    systemTime: reachable.every((s) => s.systemTime),
  };
}

function sameClockState(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.fakeTimers === b.fakeTimers && a.systemTime === b.systemTime;
}

function assignClockState(target, next) {
  target.fakeTimers = next.fakeTimers;
  target.systemTime = next.systemTime;
}

function mergeLabeledStateMaps(a, b) {
  if (!a && !b) return null;
  const out = new Map();
  if (a) {
    for (const [k, v] of a.entries()) {
      out.set(k, cloneClockState(v));
    }
  }
  if (b) {
    for (const [k, v] of b.entries()) {
      if (out.has(k)) {
        out.set(k, joinClockStates([out.get(k), v]));
      } else {
        out.set(k, cloneClockState(v));
      }
    }
  }
  return out.size > 0 ? out : null;
}

function emptyFlow(normal = null) {
  return {
    normal: cloneClockState(normal),
    breakOut: null,
    continueOut: null,
    returnOut: null,
    throwOut: null,
    labeledBreaks: null,
    labeledContinues: null,
  };
}

function allLabeledStates(map) {
  return map ? [...map.values()] : [];
}

function isFunctionLikeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function scanCodeAstForClockViolations(relFile, raw, ext, violations) {
  const sourceFile = ts.createSourceFile(
    relFile,
    raw,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForExt(ext),
  );

  function recordIfViolation(field, valueExpr, state, record) {
    if (!record || !state) return;
    if (!field || !expiryFieldNames.has(field)) return;
    if (state.fakeTimers && state.systemTime) return;
    const hardcoded = extractHardcodedIsoLiteral(valueExpr);
    if (!hardcoded || hardcoded.year <= 2020) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(valueExpr.getStart(sourceFile));
    violations.push(
      issue(
        relFile,
        line + 1,
        `Hardcoded ISO expiry/lease literal on "${field}" without active frozen clock; use a relative offset, vi.useFakeTimers()+setSystemTime() in scope, or <=2020 expired sentinel`,
      ),
    );
  }

  function applyStateFromCall(callExpr, state, throwSink) {
    const effect = classifyClockCall(callExpr);
    if (!effect) return;
    if (effect.kind === 'useFakeTimers') {
      if (effect.fakesDate) {
        state.fakeTimers = true;
        if (effect.pinsNow) state.systemTime = true;
      }
    } else if (effect.kind === 'setSystemTime') {
      state.systemTime = true;
    } else if (effect.kind === 'useRealTimers') {
      state.fakeTimers = false;
      state.systemTime = false;
      if (throwSink) {
        throwSink.state = joinClockStates([throwSink.state, state]);
      }
    }
  }

  function walkExpression(node, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks) {
    if (!node || !state) return;

    if (isFunctionLikeNode(node)) {
      analyzeFunctionBody(node, cloneClockState(state), hookEntryState, record);
      return;
    }

    if (ts.isPropertyAssignment(node)) {
      const field = propertyNameText(node.name);
      recordIfViolation(field, node.initializer, state, record);
      walkExpression(node.initializer, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      return;
    }

    if (ts.isVariableDeclaration(node)) {
      const field = ts.isIdentifier(node.name) ? node.name.text : null;
      if (node.initializer) {
        recordIfViolation(field, node.initializer, state, record);
        walkExpression(node.initializer, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      }
      return;
    }

    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsToken) {
        const field = assignmentTargetField(node.left);
        recordIfViolation(field, node.right, state, record);
        walkExpression(node.left, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
        walkExpression(node.right, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
        return;
      }
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        walkExpression(node.left, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
        if (throwSink) {
          throwSink.state = joinClockStates([throwSink.state, state]);
        }
        const rightState = cloneClockState(state);
        walkExpression(node.right, rightState, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
        assignClockState(state, joinClockStates([state, rightState]));
        return;
      }
    }

    if (ts.isConditionalExpression(node)) {
      walkExpression(node.condition, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      if (throwSink) {
        throwSink.state = joinClockStates([throwSink.state, state]);
      }
      const whenTrueState = cloneClockState(state);
      const whenFalseState = cloneClockState(state);
      walkExpression(node.whenTrue, whenTrueState, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      walkExpression(node.whenFalse, whenFalseState, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      assignClockState(state, joinClockStates([whenTrueState, whenFalseState]));
      return;
    }

    if (ts.isCallExpression(node)) {
      // Evaluate callee first so chained `vi.useFakeTimers().setSystemTime(...)` applies in order.
      walkExpression(node.expression, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      const calleeRoot = rootCalleeName(node.expression);
      const isDescribe = calleeRoot === 'describe';
      const isItOrTest = calleeRoot === 'it' || calleeRoot === 'test';
      const isBeforeHook = calleeRoot === 'beforeEach' || calleeRoot === 'beforeAll';
      const isAfterHook = calleeRoot === 'afterEach' || calleeRoot === 'afterAll';

      for (const arg of node.arguments) {
        if (isFunctionLikeNode(arg) && (isDescribe || isItOrTest || isBeforeHook || isAfterHook)) {
          if (isDescribe) {
            const parentCtx = suiteCtx ?? {
              beforeAllState: { fakeTimers: false, systemTime: false },
              beforeEachFns: [],
              testEntryState: cloneClockState(hookEntryState),
            };
            analyzeSuiteCallback(arg, parentCtx, record);
          } else if (isItOrTest) {
            const entry = suiteCtx ? suiteCtx.testEntryState : hookEntryState;
            analyzeFunctionBody(arg, cloneClockState(entry), entry, record);
          } else if (isBeforeHook) {
            if (!checkedHooks?.has(arg)) {
              const entry = suiteCtx ? suiteCtx.testEntryState : hookEntryState;
              analyzeFunctionBody(arg, cloneClockState(entry), entry, record);
            }
          } else if (isAfterHook) {
            const unfrozen = { fakeTimers: false, systemTime: false };
            analyzeFunctionBody(arg, unfrozen, unfrozen, record);
          }
        } else {
          walkExpression(arg, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
        }
      }

      if (throwSink) {
        throwSink.state = joinClockStates([throwSink.state, state]);
      }
      applyStateFromCall(node, state, throwSink);
      return;
    }

    ts.forEachChild(node, (child) =>
      walkExpression(child, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks),
    );
  }

  function analyzeFunctionBody(fnNode, localState, hookEntryState, record) {
    if (!fnNode.body) return emptyFlow(localState);
    if (ts.isBlock(fnNode.body)) {
      return analyzeStatements(fnNode.body.statements, localState, null, hookEntryState, record, null);
    }
    const state = cloneClockState(localState);
    const throwSink = { state: cloneClockState(state) };
    walkExpression(fnNode.body, state, throwSink, null, hookEntryState, record, null);
    return { ...emptyFlow(state), throwOut: throwSink.state };
  }

  function analyzeLoopStatement(stmt, entryState, suiteCtx, hookEntryState, record, checkedHooks, loopLabel) {
    const state = cloneClockState(entryState);
    const throwSink = { state: cloneClockState(state) };

    const consumeContinue = (flow) => {
      let cont = flow.continueOut;
      let nextLabeledContinues = flow.labeledContinues;
      if (loopLabel && nextLabeledContinues?.has(loopLabel)) {
        cont = joinClockStates([cont, nextLabeledContinues.get(loopLabel)]);
        nextLabeledContinues = new Map(nextLabeledContinues);
        nextLabeledContinues.delete(loopLabel);
        if (nextLabeledContinues.size === 0) nextLabeledContinues = null;
      }
      return { cont, labeledContinues: nextLabeledContinues };
    };

    const consumeBreak = (flow) => {
      let brk = flow.breakOut;
      let nextLabeledBreaks = flow.labeledBreaks;
      if (loopLabel && nextLabeledBreaks?.has(loopLabel)) {
        brk = joinClockStates([brk, nextLabeledBreaks.get(loopLabel)]);
        nextLabeledBreaks = new Map(nextLabeledBreaks);
        nextLabeledBreaks.delete(loopLabel);
        if (nextLabeledBreaks.size === 0) nextLabeledBreaks = null;
      }
      return { brk, labeledBreaks: nextLabeledBreaks };
    };

    if (ts.isDoStatement(stmt)) {
      // Pass 1 (silent) to reach fixed-point iteration entry state across continue/back-edge.
      const pass1 = analyzeStatement(stmt.statement, cloneClockState(state), suiteCtx, hookEntryState, false, checkedHooks);
      const { cont: cont1 } = consumeContinue(pass1);
      const back1 = joinClockStates([pass1.normal, cont1]);
      let iterEntry = cloneClockState(state);
      if (back1) {
        const condState1 = cloneClockState(back1);
        walkExpression(stmt.expression, condState1, null, suiteCtx, hookEntryState, false, checkedHooks);
        iterEntry = joinClockStates([state, condState1]);
      }

      // Final pass (recording violations).
      const bodyFlow = analyzeStatement(stmt.statement, cloneClockState(iterEntry), suiteCtx, hookEntryState, record, checkedHooks);
      const { cont, labeledContinues } = consumeContinue(bodyFlow);
      const { brk, labeledBreaks } = consumeBreak(bodyFlow);
      const back = joinClockStates([bodyFlow.normal, cont]);
      let afterCond = null;
      if (back) {
        afterCond = cloneClockState(back);
        walkExpression(stmt.expression, afterCond, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      }
      return {
        normal: joinClockStates([brk, afterCond]),
        breakOut: null,
        continueOut: null,
        returnOut: bodyFlow.returnOut,
        throwOut: joinClockStates([throwSink.state, bodyFlow.throwOut]),
        labeledBreaks,
        labeledContinues,
      };
    }

    // One-time loop setup (`for` initializer, `for-of`/`for-in` iterable expression).
    if (ts.isForStatement(stmt) && stmt.initializer) {
      walkExpression(stmt.initializer, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
    } else if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
      walkExpression(stmt.expression, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
    }
    const preLoop = cloneClockState(state);

    const evalLoopHeader = (headState, rec, sink) => {
      const s = cloneClockState(headState);
      if (ts.isForStatement(stmt)) {
        if (stmt.condition) {
          walkExpression(stmt.condition, s, sink, suiteCtx, hookEntryState, rec, checkedHooks);
        }
      } else if (ts.isWhileStatement(stmt)) {
        walkExpression(stmt.expression, s, sink, suiteCtx, hookEntryState, rec, checkedHooks);
      } else if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
        walkExpression(stmt.initializer, s, sink, suiteCtx, hookEntryState, rec, checkedHooks);
      }
      return s;
    };

    // Pass 1 (silent) to reach fixed-point iteration head state.
    const bodyEntry1 = evalLoopHeader(preLoop, false, null);
    const pass1 = analyzeStatement(stmt.statement, cloneClockState(bodyEntry1), suiteCtx, hookEntryState, false, checkedHooks);
    const { cont: cont1 } = consumeContinue(pass1);
    let back1 = joinClockStates([pass1.normal, cont1]);
    if (back1 && ts.isForStatement(stmt) && stmt.incrementor) {
      back1 = cloneClockState(back1);
      walkExpression(stmt.incrementor, back1, null, suiteCtx, hookEntryState, false, checkedHooks);
    }
    const iterHead = joinClockStates([preLoop, back1]);

    // Final pass (recording violations).
    const bodyEntry = evalLoopHeader(iterHead, record, throwSink);
    const bodyFlow = analyzeStatement(stmt.statement, cloneClockState(bodyEntry), suiteCtx, hookEntryState, record, checkedHooks);
    const { cont, labeledContinues } = consumeContinue(bodyFlow);
    const { brk, labeledBreaks } = consumeBreak(bodyFlow);
    let back = joinClockStates([bodyFlow.normal, cont]);
    if (back && ts.isForStatement(stmt) && stmt.incrementor) {
      back = cloneClockState(back);
      walkExpression(stmt.incrementor, back, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
    }

    return {
      normal: joinClockStates([bodyEntry, brk, back]),
      breakOut: null,
      continueOut: null,
      returnOut: bodyFlow.returnOut,
      throwOut: joinClockStates([throwSink.state, bodyFlow.throwOut]),
      labeledBreaks,
      labeledContinues,
    };
  }

  function analyzeStatement(stmt, entryState, suiteCtx, hookEntryState, record, checkedHooks, activeLabel = null) {
    if (ts.isFunctionDeclaration(stmt)) {
      // Named helper functions inherit enclosing suite hook state, not sibling local freezes.
      const helperEntry = suiteCtx ? suiteCtx.testEntryState : hookEntryState;
      analyzeFunctionBody(stmt, cloneClockState(helperEntry), helperEntry, record);
      return emptyFlow(entryState);
    }

    if (!entryState) {
      return emptyFlow(null);
    }

    if (ts.isBlock(stmt)) {
      return analyzeStatements(stmt.statements, entryState, suiteCtx, hookEntryState, record, checkedHooks);
    }

    if (ts.isLabeledStatement(stmt)) {
      const labelName = stmt.label.text;
      const inner = stmt.statement;
      if (
        ts.isForStatement(inner) ||
        ts.isForOfStatement(inner) ||
        ts.isForInStatement(inner) ||
        ts.isWhileStatement(inner) ||
        ts.isDoStatement(inner)
      ) {
        return analyzeLoopStatement(inner, entryState, suiteCtx, hookEntryState, record, checkedHooks, labelName);
      }
      const flow = analyzeStatement(inner, entryState, suiteCtx, hookEntryState, record, checkedHooks, labelName);
      if (flow.labeledBreaks?.has(labelName)) {
        const nextBreaks = new Map(flow.labeledBreaks);
        const targetState = nextBreaks.get(labelName);
        nextBreaks.delete(labelName);
        return {
          ...flow,
          normal: joinClockStates([flow.normal, targetState]),
          labeledBreaks: nextBreaks.size > 0 ? nextBreaks : null,
        };
      }
      return flow;
    }

    if (ts.isReturnStatement(stmt)) {
      const state = cloneClockState(entryState);
      const throwSink = { state: cloneClockState(state) };
      if (stmt.expression) {
        walkExpression(stmt.expression, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      }
      return {
        ...emptyFlow(null),
        returnOut: state,
        throwOut: throwSink.state,
      };
    }

    if (ts.isThrowStatement(stmt)) {
      const state = cloneClockState(entryState);
      const throwSink = { state: cloneClockState(state) };
      if (stmt.expression) {
        walkExpression(stmt.expression, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      }
      return {
        ...emptyFlow(null),
        throwOut: joinClockStates([throwSink.state, state]),
      };
    }

    if (ts.isBreakStatement(stmt)) {
      const state = cloneClockState(entryState);
      if (stmt.label) {
        return {
          ...emptyFlow(null),
          labeledBreaks: new Map([[stmt.label.text, state]]),
        };
      }
      return { ...emptyFlow(null), breakOut: state };
    }

    if (ts.isContinueStatement(stmt)) {
      const state = cloneClockState(entryState);
      if (stmt.label) {
        return {
          ...emptyFlow(null),
          labeledContinues: new Map([[stmt.label.text, state]]),
        };
      }
      return { ...emptyFlow(null), continueOut: state };
    }

    if (ts.isTryStatement(stmt)) {
      const preTry = cloneClockState(entryState);
      const tryFlow = analyzeStatements(
        stmt.tryBlock.statements,
        preTry,
        suiteCtx,
        hookEntryState,
        record,
        checkedHooks,
      );
      let merged = tryFlow;
      if (stmt.catchClause) {
        const catchEntry = joinClockStates([preTry, tryFlow.throwOut]);
        const catchFlow = analyzeStatements(
          stmt.catchClause.block.statements,
          catchEntry,
          suiteCtx,
          hookEntryState,
          record,
          checkedHooks,
        );
        merged = {
          normal: joinClockStates([tryFlow.normal, catchFlow.normal]),
          breakOut: joinClockStates([tryFlow.breakOut, catchFlow.breakOut]),
          continueOut: joinClockStates([tryFlow.continueOut, catchFlow.continueOut]),
          returnOut: joinClockStates([tryFlow.returnOut, catchFlow.returnOut]),
          throwOut: catchFlow.throwOut,
          labeledBreaks: mergeLabeledStateMaps(tryFlow.labeledBreaks, catchFlow.labeledBreaks),
          labeledContinues: mergeLabeledStateMaps(tryFlow.labeledContinues, catchFlow.labeledContinues),
        };
      }

      if (stmt.finallyBlock) {
        const conservativeEntry =
          joinClockStates([
            merged.normal,
            merged.breakOut,
            merged.continueOut,
            merged.returnOut,
            merged.throwOut,
            ...allLabeledStates(merged.labeledBreaks),
            ...allLabeledStates(merged.labeledContinues),
          ]) ?? cloneClockState(preTry);
        const finFlow = analyzeStatements(
          stmt.finallyBlock.statements,
          conservativeEntry,
          suiteCtx,
          hookEntryState,
          record,
          checkedHooks,
        );

        const applyFinally = (exitState) => {
          if (!exitState) return null;
          if (!finFlow.normal) return null;
          if (sameClockState(exitState, conservativeEntry)) {
            return cloneClockState(finFlow.normal);
          }
          const exact = analyzeStatements(
            stmt.finallyBlock.statements,
            exitState,
            suiteCtx,
            hookEntryState,
            false,
            checkedHooks,
          );
          return exact.normal;
        };

        const applyFinallyToMap = (map) => {
          if (!map) return null;
          const out = new Map();
          for (const [k, v] of map.entries()) {
            const next = applyFinally(v);
            if (next) out.set(k, next);
          }
          return out.size > 0 ? out : null;
        };

        merged = {
          normal: applyFinally(merged.normal),
          breakOut: joinClockStates([applyFinally(merged.breakOut), finFlow.breakOut]),
          continueOut: joinClockStates([applyFinally(merged.continueOut), finFlow.continueOut]),
          returnOut: joinClockStates([applyFinally(merged.returnOut), finFlow.returnOut]),
          throwOut: joinClockStates([applyFinally(merged.throwOut), finFlow.throwOut]),
          labeledBreaks: mergeLabeledStateMaps(applyFinallyToMap(merged.labeledBreaks), finFlow.labeledBreaks),
          labeledContinues: mergeLabeledStateMaps(applyFinallyToMap(merged.labeledContinues), finFlow.labeledContinues),
        };
      }

      return merged;
    }

    if (ts.isIfStatement(stmt)) {
      const condState = cloneClockState(entryState);
      const throwSink = { state: cloneClockState(condState) };
      walkExpression(stmt.expression, condState, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      const thenFlow = analyzeStatement(
        stmt.thenStatement,
        cloneClockState(condState),
        suiteCtx,
        hookEntryState,
        record,
        checkedHooks,
      );
      const elseFlow = stmt.elseStatement
        ? analyzeStatement(
            stmt.elseStatement,
            cloneClockState(condState),
            suiteCtx,
            hookEntryState,
            record,
            checkedHooks,
          )
        : emptyFlow(condState);
      return {
        normal: joinClockStates([thenFlow.normal, elseFlow.normal]),
        breakOut: joinClockStates([thenFlow.breakOut, elseFlow.breakOut]),
        continueOut: joinClockStates([thenFlow.continueOut, elseFlow.continueOut]),
        returnOut: joinClockStates([thenFlow.returnOut, elseFlow.returnOut]),
        throwOut: joinClockStates([throwSink.state, thenFlow.throwOut, elseFlow.throwOut]),
        labeledBreaks: mergeLabeledStateMaps(thenFlow.labeledBreaks, elseFlow.labeledBreaks),
        labeledContinues: mergeLabeledStateMaps(thenFlow.labeledContinues, elseFlow.labeledContinues),
      };
    }

    if (ts.isSwitchStatement(stmt)) {
      const discState = cloneClockState(entryState);
      const throwSink = { state: cloneClockState(discState) };
      walkExpression(stmt.expression, discState, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
      const switchEntry = cloneClockState(discState);

      let fallthrough = null;
      let hasDefault = false;
      const breakStates = [];
      const continueStates = [];
      const returnStates = [];
      const throwStates = [throwSink.state];
      let labeledBreaks = null;
      let labeledContinues = null;

      for (const clause of stmt.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) hasDefault = true;
        if (ts.isCaseClause(clause)) {
          walkExpression(clause.expression, cloneClockState(switchEntry), throwSink, suiteCtx, hookEntryState, record, checkedHooks);
        }
        const clauseEntry = joinClockStates([switchEntry, fallthrough]);
        const clauseFlow = analyzeStatements(
          clause.statements,
          clauseEntry,
          suiteCtx,
          hookEntryState,
          record,
          checkedHooks,
        );
        if (clauseFlow.breakOut) breakStates.push(clauseFlow.breakOut);
        if (clauseFlow.continueOut) continueStates.push(clauseFlow.continueOut);
        if (clauseFlow.returnOut) returnStates.push(clauseFlow.returnOut);
        if (clauseFlow.throwOut) throwStates.push(clauseFlow.throwOut);
        labeledBreaks = mergeLabeledStateMaps(labeledBreaks, clauseFlow.labeledBreaks);
        labeledContinues = mergeLabeledStateMaps(labeledContinues, clauseFlow.labeledContinues);
        fallthrough = clauseFlow.normal;
      }

      const exitNormals = [...breakStates];
      if (fallthrough) exitNormals.push(fallthrough);
      if (!hasDefault) exitNormals.push(switchEntry);

      return {
        normal: joinClockStates(exitNormals),
        breakOut: null,
        continueOut: joinClockStates(continueStates),
        returnOut: joinClockStates(returnStates),
        throwOut: joinClockStates([...throwStates, throwSink.state]),
        labeledBreaks,
        labeledContinues,
      };
    }

    if (
      ts.isForStatement(stmt) ||
      ts.isForOfStatement(stmt) ||
      ts.isForInStatement(stmt) ||
      ts.isWhileStatement(stmt) ||
      ts.isDoStatement(stmt)
    ) {
      return analyzeLoopStatement(stmt, entryState, suiteCtx, hookEntryState, record, checkedHooks, activeLabel);
    }

    const state = cloneClockState(entryState);
    const throwSink = { state: cloneClockState(state) };
    walkExpression(stmt, state, throwSink, suiteCtx, hookEntryState, record, checkedHooks);
    return {
      ...emptyFlow(state),
      throwOut: throwSink.state,
    };
  }

  function analyzeStatements(statements, entryState, suiteCtx, hookEntryState, record, checkedHooks) {
    let cur = cloneClockState(entryState);
    let breakOut = null;
    let continueOut = null;
    let returnOut = null;
    let throwOut = null;
    let labeledBreaks = null;
    let labeledContinues = null;

    for (const stmt of statements) {
      if (cur === null) {
        if (ts.isFunctionDeclaration(stmt)) {
          analyzeStatement(stmt, null, suiteCtx, hookEntryState, record, checkedHooks);
        }
        continue;
      }
      throwOut = joinClockStates([throwOut, cur]);
      const res = analyzeStatement(stmt, cur, suiteCtx, hookEntryState, record, checkedHooks);
      breakOut = joinClockStates([breakOut, res.breakOut]);
      continueOut = joinClockStates([continueOut, res.continueOut]);
      returnOut = joinClockStates([returnOut, res.returnOut]);
      throwOut = joinClockStates([throwOut, res.throwOut]);
      labeledBreaks = mergeLabeledStateMaps(labeledBreaks, res.labeledBreaks);
      labeledContinues = mergeLabeledStateMaps(labeledContinues, res.labeledContinues);
      cur = res.normal;
    }

    return {
      normal: cur,
      breakOut,
      continueOut,
      returnOut,
      throwOut,
      labeledBreaks,
      labeledContinues,
    };
  }

  function collectDirectSuiteHooks(statements, beforeAllFns, beforeEachFns, collectedSet) {
    for (const stmt of statements) {
      if (ts.isBlock(stmt)) {
        collectDirectSuiteHooks(stmt.statements, beforeAllFns, beforeEachFns, collectedSet);
        continue;
      }
      if (!ts.isExpressionStatement(stmt)) continue;
      const expr = unwrapExpression(stmt.expression);
      if (!ts.isCallExpression(expr)) continue;
      const calleeRoot = rootCalleeName(expr.expression);
      if (calleeRoot !== 'beforeAll' && calleeRoot !== 'beforeEach') continue;
      for (const arg of expr.arguments) {
        if (!isFunctionLikeNode(arg)) continue;
        collectedSet.add(arg);
        if (calleeRoot === 'beforeAll') {
          beforeAllFns.push(arg);
        } else {
          beforeEachFns.push(arg);
        }
      }
    }
  }

  function analyzeSuiteStatements(statements, parentSuiteCtx, record) {
    const localBeforeAllFns = [];
    const localBeforeEachFns = [];
    const collectedHooks = new WeakSet();
    collectDirectSuiteHooks(statements, localBeforeAllFns, localBeforeEachFns, collectedHooks);

    // Phase 1a: run all `beforeAll` hooks in Vitest order (parent beforeAll already applied).
    let suiteBeforeAllState = cloneClockState(parentSuiteCtx.beforeAllState);
    for (const fnNode of localBeforeAllFns) {
      const res = analyzeFunctionBody(fnNode, cloneClockState(suiteBeforeAllState), suiteBeforeAllState, record);
      suiteBeforeAllState =
        joinClockStates([res.normal, res.returnOut]) ?? { fakeTimers: false, systemTime: false };
    }

    // Phase 1b: compute effective test entry state by applying outer -> inner `beforeEach` hooks
    // AFTER all `beforeAll` hooks (matching Vitest runtime hook order regardless of declaration position).
    let suiteTestEntryState = cloneClockState(suiteBeforeAllState);
    for (const fnNode of parentSuiteCtx.beforeEachFns) {
      const res = analyzeFunctionBody(fnNode, cloneClockState(suiteTestEntryState), suiteTestEntryState, false);
      suiteTestEntryState =
        joinClockStates([res.normal, res.returnOut]) ?? { fakeTimers: false, systemTime: false };
    }
    for (const fnNode of localBeforeEachFns) {
      const res = analyzeFunctionBody(fnNode, cloneClockState(suiteTestEntryState), suiteTestEntryState, record);
      suiteTestEntryState =
        joinClockStates([res.normal, res.returnOut]) ?? { fakeTimers: false, systemTime: false };
    }

    const currentSuiteCtx = {
      beforeAllState: suiteBeforeAllState,
      beforeEachFns: [...parentSuiteCtx.beforeEachFns, ...localBeforeEachFns],
      testEntryState: suiteTestEntryState,
    };

    // Phase 2: analyze all statements, tests, nested describes, and top-level inline code.
    analyzeStatements(
      statements,
      { fakeTimers: false, systemTime: false },
      currentSuiteCtx,
      suiteTestEntryState,
      record,
      collectedHooks,
    );
  }

  function analyzeSuiteCallback(fnNode, parentSuiteCtx, record) {
    if (!fnNode.body) return;
    if (ts.isBlock(fnNode.body)) {
      analyzeSuiteStatements(fnNode.body.statements, parentSuiteCtx, record);
    } else {
      const state = { fakeTimers: false, systemTime: false };
      walkExpression(fnNode.body, state, null, parentSuiteCtx, parentSuiteCtx.testEntryState, record, null);
    }
  }

  analyzeSuiteStatements(
    sourceFile.statements,
    {
      beforeAllState: { fakeTimers: false, systemTime: false },
      beforeEachFns: [],
      testEntryState: { fakeTimers: false, systemTime: false },
    },
    true,
  );
}

function scanJsonAstForClockViolations(relFile, raw, violations) {
  const jsonFile = ts.parseJsonText(relFile, raw);
  function visit(node) {
    if (ts.isPropertyAssignment(node)) {
      const field = propertyNameText(node.name);
      if (field && expiryFieldNames.has(field)) {
        const iso = matchIsoStringNode(unwrapExpression(node.initializer));
        if (iso && iso.year > 2020 && iso.year < 2099) {
          const { line } = jsonFile.getLineAndCharacterOfPosition(
            node.initializer.getStart(jsonFile),
          );
          violations.push(
            issue(
              relFile,
              line + 1,
              `Hardcoded near-term ISO expiry/lease literal on "${field}" in JSON fixture; use <=2020 expired sentinel or >=2099 far-future sentinel`,
            ),
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(jsonFile);
}

function clockScanRoots(root) {
  const roots = ['tests', 'fixtures'];
  for (const container of ['packages', 'apps']) {
    const dirPath = join(root, container);
    const stat = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) continue;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || clockIgnoredDirs.has(entry.name)) continue;
      for (const sub of ['tests', 'src/__tests__']) {
        const rel = `${container}/${entry.name}/${sub}`;
        if (lstatSync(join(root, rel), { throwIfNoEntry: false })?.isDirectory()) {
          roots.push(rel);
        }
      }
    }
  }
  return roots.sort();
}

function checkClockDeterminism(root) {
  const violations = [];
  let scannedFiles = 0;

  function scanFile(relFile, fullPath) {
    const extMatch = /\.[^.]+$/.exec(relFile);
    const ext = extMatch ? extMatch[0].toLowerCase() : '';
    if (!clockScanExts.has(ext)) return;

    const raw = readFileSync(fullPath, 'utf8');
    scannedFiles++;
    if (ext === '.json') {
      scanJsonAstForClockViolations(relFile, raw, violations);
      return;
    }

    scanCodeAstForClockViolations(relFile, raw, ext, violations);
  }

  function visit(relPath) {
    const fullPath = join(root, relPath);
    try {
      const entry = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!entry || entry.isSymbolicLink()) return;
      if (entry.isDirectory()) {
        for (const name of readdirSync(fullPath).sort()) {
          if (clockIgnoredDirs.has(name)) continue;
          visit(`${relPath}/${name}`);
        }
        return;
      }
      if (entry.isFile()) {
        const real = realpathSync.native(fullPath);
        if (insideRoot(root, real)) scanFile(relPath, real);
      }
    } catch (error) {
      violations.push(issue(relPath, null, `Cannot scan clock-determinism path (${error.code ?? 'unknown error'})`));
    }
  }

  for (const relRoot of clockScanRoots(root)) {
    if (lstatSync(join(root, relRoot), { throwIfNoEntry: false })) {
      visit(relRoot);
    }
  }

  return report(
    'clock-determinism',
    `Scanned ${scannedFiles} test/fixture file(s) with 0 hardcoded expiry/lease time bombs`,
    violations,
  );
}

function stripInlineCodeSpans(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      out += line[i] + line[i + 1];
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let tickCount = 1;
      while (i + tickCount < line.length && line[i + tickCount] === '`') tickCount++;
      let search = i + tickCount;
      let closeIndex = -1;
      while (search < line.length) {
        const pos = line.indexOf('`', search);
        if (pos === -1) break;
        let run = 1;
        while (pos + run < line.length && line[pos + run] === '`') run++;
        if (run === tickCount) {
          closeIndex = pos;
          break;
        }
        search = pos + run;
      }
      if (closeIndex !== -1) {
        out += ' '.repeat(closeIndex + tickCount - i);
        i = closeIndex + tickCount;
        continue;
      }
      out += '`'.repeat(tickCount);
      i += tickCount;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

function visibleMarkdownLines(lines) {
  const visibleLines = [];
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

    visibleLines.push({
      lineNumber: index + 1,
      raw: visible,
      text: stripInlineCodeSpans(visible),
    });
  }

  return visibleLines;
}

function extractInlineLinks(line) {
  const links = [];
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] !== ']' || line[i + 1] !== '(') continue;
    if (line.lastIndexOf('[', i - 1) === -1) continue;

    let p = i + 2;
    while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
    if (p >= line.length) continue;

    let target = '';
    let isAngle = false;
    if (line[p] === '<') {
      isAngle = true;
      p++;
      const start = p;
      while (p < line.length && line[p] !== '>') {
        if (line[p] === '\\' && p + 1 < line.length) {
          p += 2;
          continue;
        }
        p++;
      }
      if (p >= line.length || line[p] !== '>') continue;
      target = line.slice(start, p).trim();
      p++;
    } else {
      const start = p;
      let depth = 0;
      while (p < line.length) {
        if (line[p] === '\\' && p + 1 < line.length) {
          p += 2;
          continue;
        }
        if (line[p] === '(') {
          depth++;
          p++;
          continue;
        }
        if (line[p] === ')') {
          if (depth === 0) break;
          depth--;
          p++;
          continue;
        }
        if (line[p] === ' ' || line[p] === '\t') break;
        p++;
      }
      target = line.slice(start, p).trim();
    }

    while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
    if (p < line.length && (line[p] === '"' || line[p] === "'" || line[p] === '(')) {
      const closeChar = line[p] === '(' ? ')' : line[p];
      p++;
      while (p < line.length && line[p] !== closeChar) {
        if (line[p] === '\\' && p + 1 < line.length) {
          p += 2;
          continue;
        }
        p++;
      }
      if (p < line.length && line[p] === closeChar) {
        p++;
        while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
      }
    }

    if (p < line.length && line[p] === ')' && target.length > 0) {
      links.push({ target, isAngle });
      i = p;
    }
  }
  return links;
}

function stripHeadingInlineMarkdown(title) {
  return title
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/<[^>]+>/g, '');
}

function githubHeadingSlug(rawTitle) {
  return stripHeadingInlineMarkdown(rawTitle)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

function checkMarkdownLinks(root) {
  const violations = [];
  const markdownFiles = [];
  const headingSlugCache = new Map();

  function getHeadingSlugs(filePath) {
    let cached = headingSlugCache.get(filePath);
    if (cached) return cached;
    const content = readFileSync(filePath, 'utf8');
    const headings = markdownHeadings(physicalLines(content));
    const slugs = new Set();
    const counts = new Map();
    for (const heading of headings) {
      const base = githubHeadingSlug(heading.title);
      if (!base) continue;
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      slugs.add(seen === 0 ? base : `${base}-${seen}`);
    }
    headingSlugCache.set(filePath, slugs);
    return slugs;
  }

  function collectMarkdown(relDir) {
    const dirPath = relDir ? join(root, relDir) : root;
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch (error) {
      violations.push(issue(relDir || '.', null, `Cannot scan markdown directory (${error.code ?? 'unknown error'})`));
      return;
    }

    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const fullPath = join(root, relPath);

      if (entry.isDirectory()) {
        if (markdownSkipDirs.has(entry.name)) continue;
        collectMarkdown(relPath);
        continue;
      }
      if (!entry.name.toLowerCase().endsWith('.md')) continue;

      if (entry.isSymbolicLink()) {
        if (relPath === 'CLAUDE.md') {
          try {
            const linkTarget = readlinkSync(fullPath, 'utf8');
            const realTarget = realpathSync.native(fullPath);
            if (linkTarget === 'AGENTS.md' && insideRoot(root, realTarget) && statSync(realTarget).isFile()) {
              continue;
            }
          } catch {
            // Fall through to report dangling/broken CLAUDE.md symlink
          }
        }
        try {
          const realTarget = realpathSync.native(fullPath);
          if (!insideRoot(root, realTarget) || !statSync(realTarget).isFile()) {
            violations.push(issue(relPath, null, 'Markdown symbolic link resolves outside the repository or not to a regular file'));
            continue;
          }
          markdownFiles.push({ relPath, fullPath, readPath: realTarget });
        } catch (error) {
          violations.push(issue(relPath, null, `Broken markdown symbolic link (${error.code ?? 'unknown error'})`));
        }
        continue;
      }

      if (entry.isFile()) {
        markdownFiles.push({ relPath, fullPath, readPath: fullPath });
      }
    }
  }

  function validateTarget(relPath, fullPath, readPath, lineNumber, rawTarget, isAngle) {
    const target = rawTarget.trim();
    if (!target || externalSchemeRegex.test(target)) return;
    if (isAngle && relPath.startsWith('work/_templates/')) return;

    const hashIdx = target.indexOf('#');
    let pathPart = hashIdx === -1 ? target : target.slice(0, hashIdx);
    let anchor = hashIdx === -1 ? null : target.slice(hashIdx + 1);
    const queryIdx = pathPart.indexOf('?');
    if (queryIdx !== -1) pathPart = pathPart.slice(0, queryIdx);
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // Keep raw pathPart when malformed percent-encoding appears
    }
    if (anchor !== null) {
      try {
        anchor = decodeURIComponent(anchor);
      } catch {
        // Keep raw anchor
      }
    }
    if (!pathPart) {
      if (anchor) {
        const slugs = getHeadingSlugs(readPath);
        if (!slugs.has(anchor.toLowerCase())) {
          violations.push(issue(relPath, lineNumber, `Broken markdown heading anchor: ${target}`));
        }
      }
      return;
    }

    if (pathPart.startsWith('/') || /^[A-Za-z]:[\\/]/.test(pathPart)) {
      violations.push(issue(relPath, lineNumber, `Absolute markdown link path is not allowed: ${target}`));
      return;
    }

    const resolved = resolve(dirname(fullPath), pathPart);
    if (!insideRoot(root, resolved)) {
      violations.push(issue(relPath, lineNumber, `Markdown link escapes repository root: ${target}`));
      return;
    }

    let realTarget;
    try {
      realTarget = realpathSync.native(resolved);
    } catch {
      violations.push(issue(relPath, lineNumber, `Broken markdown link target: ${target}`));
      return;
    }
    if (!insideRoot(root, realTarget)) {
      violations.push(issue(relPath, lineNumber, `Markdown link target resolves outside the repository: ${target}`));
      return;
    }

    let targetStat;
    try {
      targetStat = statSync(realTarget);
    } catch {
      violations.push(issue(relPath, lineNumber, `Broken markdown link target: ${target}`));
      return;
    }
    if (!targetStat.isFile() && !targetStat.isDirectory()) {
      violations.push(issue(relPath, lineNumber, `Markdown link target is not a file or directory: ${target}`));
      return;
    }

    if (anchor && targetStat.isFile() && realTarget.toLowerCase().endsWith('.md')) {
      const slugs = getHeadingSlugs(realTarget);
      if (!slugs.has(anchor.toLowerCase())) {
        violations.push(issue(relPath, lineNumber, `Broken markdown heading anchor: ${target}`));
      }
    }
  }

  collectMarkdown('');
  let checkedLinks = 0;

  for (const { relPath, fullPath, readPath } of markdownFiles) {
    let content;
    try {
      content = readFileSync(readPath, 'utf8');
    } catch (error) {
      violations.push(issue(relPath, null, `Cannot read markdown file (${error.code ?? 'unknown error'})`));
      continue;
    }

    const visibleLines = visibleMarkdownLines(physicalLines(content));
    const refDefs = new Map();
    const defLines = new Set();

    for (const { lineNumber, raw } of visibleLines) {
      const match = refDefRegex.exec(raw);
      if (!match) continue;
      defLines.add(lineNumber);
      const label = match[1].trim().replace(/\s+/g, ' ').toLowerCase();
      if (!refDefs.has(label)) {
        refDefs.set(label, {
          target: match[2] ?? match[3],
          isAngle: match[2] !== undefined,
          lineNumber,
        });
      }
    }

    for (const { lineNumber, text } of visibleLines) {
      if (defLines.has(lineNumber)) continue;
      for (const { target, isAngle } of extractInlineLinks(text)) {
        checkedLinks++;
        validateTarget(relPath, fullPath, readPath, lineNumber, target, isAngle);
      }
    }

    for (const { target, isAngle, lineNumber } of refDefs.values()) {
      checkedLinks++;
      validateTarget(relPath, fullPath, readPath, lineNumber, target, isAngle);
    }
  }

  return report(
    'markdown-links',
    `Verified ${markdownFiles.length} markdown file(s) and ${checkedLinks} link(s) with 0 dead links`,
    violations,
  );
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
    checkClockDeterminism(root),
    checkMarkdownLinks(root),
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

import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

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
  return { fakeTimers: state.fakeTimers, systemTime: state.systemTime };
}

function joinClockStates(states) {
  if (states.length === 0) {
    return { fakeTimers: false, systemTime: false };
  }
  return {
    fakeTimers: states.every((s) => s.fakeTimers),
    systemTime: states.every((s) => s.systemTime),
  };
}

function assignClockState(target, next) {
  target.fakeTimers = next.fakeTimers;
  target.systemTime = next.systemTime;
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

  function recordIfViolation(field, valueExpr, state) {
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

  function applyStateFromCall(callExpr, state) {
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
    }
  }

  function walkExpressionOrClause(node, state, hookState) {
    if (!node) return;

    if (isFunctionLikeNode(node)) {
      analyzeFunctionBody(node, cloneClockState(state), cloneClockState(hookState));
      return;
    }

    if (ts.isPropertyAssignment(node)) {
      const field = propertyNameText(node.name);
      recordIfViolation(field, node.initializer, state);
      walkExpressionOrClause(node.initializer, state, hookState);
      return;
    }

    if (ts.isVariableDeclaration(node)) {
      const field = ts.isIdentifier(node.name) ? node.name.text : null;
      if (node.initializer) {
        recordIfViolation(field, node.initializer, state);
        walkExpressionOrClause(node.initializer, state, hookState);
      }
      return;
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const field = assignmentTargetField(node.left);
      recordIfViolation(field, node.right, state);
      walkExpressionOrClause(node.left, state, hookState);
      walkExpressionOrClause(node.right, state, hookState);
      return;
    }

    if (ts.isCallExpression(node)) {
      // Evaluate callee first so chained `vi.useFakeTimers().setSystemTime(...)` applies in order.
      walkExpressionOrClause(node.expression, state, hookState);
      const calleeRoot = rootCalleeName(node.expression);
      const isDescribe = calleeRoot === 'describe';
      const isItOrTest = calleeRoot === 'it' || calleeRoot === 'test';
      const isBeforeHook = calleeRoot === 'beforeEach' || calleeRoot === 'beforeAll';
      const isAfterHook = calleeRoot === 'afterEach' || calleeRoot === 'afterAll';

      for (const arg of node.arguments) {
        if (isFunctionLikeNode(arg) && (isDescribe || isItOrTest || isBeforeHook || isAfterHook)) {
          if (isDescribe) {
            analyzeFunctionBody(arg, cloneClockState(hookState), cloneClockState(hookState));
          } else if (isItOrTest) {
            analyzeFunctionBody(arg, cloneClockState(hookState), cloneClockState(hookState));
          } else if (isBeforeHook) {
            // Sequential beforeEach/beforeAll hooks mutate hookState in declaration order
            // (so a later beforeEach calling vi.useRealTimers() clears an earlier freeze).
            analyzeFunctionBody(arg, hookState, cloneClockState(hookState));
          } else if (isAfterHook) {
            analyzeFunctionBody(arg, { fakeTimers: false, systemTime: false }, { fakeTimers: false, systemTime: false });
          }
        } else {
          walkExpressionOrClause(arg, state, hookState);
        }
      }

      applyStateFromCall(node, state);
      return;
    }

    ts.forEachChild(node, (child) => walkExpressionOrClause(child, state, hookState));
  }

  function analyzeFunctionBody(fnNode, localState, inheritedHookState) {
    if (!fnNode.body) return;
    if (ts.isBlock(fnNode.body)) {
      analyzeStatements(fnNode.body.statements, localState, inheritedHookState);
    } else {
      walkExpressionOrClause(fnNode.body, localState, inheritedHookState);
    }
  }

  function analyzeStatement(stmt, state, hookState) {
    if (ts.isFunctionDeclaration(stmt)) {
      // Named helper functions inherit enclosing beforeEach hook state, not sibling test local freezes.
      analyzeFunctionBody(stmt, cloneClockState(hookState), cloneClockState(hookState));
      return;
    }

    if (ts.isBlock(stmt)) {
      analyzeStatements(stmt.statements, state, hookState);
      return;
    }

    if (ts.isTryStatement(stmt)) {
      const preTry = cloneClockState(state);
      const tryState = cloneClockState(preTry);
      analyzeStatements(stmt.tryBlock.statements, tryState, cloneClockState(hookState));
      let merged = tryState;
      if (stmt.catchClause) {
        const catchState = cloneClockState(preTry);
        analyzeStatements(stmt.catchClause.block.statements, catchState, cloneClockState(hookState));
        merged = joinClockStates([tryState, catchState]);
      }
      if (stmt.finallyBlock) {
        analyzeStatements(stmt.finallyBlock.statements, merged, cloneClockState(hookState));
      }
      assignClockState(state, merged);
      return;
    }

    if (ts.isIfStatement(stmt)) {
      walkExpressionOrClause(stmt.expression, state, hookState);
      const preBranch = cloneClockState(state);
      const thenState = cloneClockState(preBranch);
      analyzeStatement(stmt.thenStatement, thenState, cloneClockState(hookState));
      const elseState = cloneClockState(preBranch);
      if (stmt.elseStatement) {
        analyzeStatement(stmt.elseStatement, elseState, cloneClockState(hookState));
      }
      assignClockState(state, joinClockStates([thenState, elseState]));
      return;
    }

    if (ts.isSwitchStatement(stmt)) {
      walkExpressionOrClause(stmt.expression, state, hookState);
      const preSwitch = cloneClockState(state);
      const branchStates = [];
      let hasDefault = false;
      for (const clause of stmt.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) hasDefault = true;
        if (ts.isCaseClause(clause)) {
          walkExpressionOrClause(clause.expression, cloneClockState(preSwitch), hookState);
        }
        const clauseState = cloneClockState(preSwitch);
        analyzeStatements(clause.statements, clauseState, cloneClockState(hookState));
        branchStates.push(clauseState);
      }
      if (!hasDefault) {
        branchStates.push(preSwitch);
      }
      assignClockState(state, joinClockStates(branchStates));
      return;
    }

    if (
      ts.isForStatement(stmt) ||
      ts.isForOfStatement(stmt) ||
      ts.isForInStatement(stmt) ||
      ts.isWhileStatement(stmt) ||
      ts.isDoStatement(stmt)
    ) {
      if (ts.isForStatement(stmt)) {
        if (stmt.initializer) walkExpressionOrClause(stmt.initializer, state, hookState);
        if (stmt.condition) walkExpressionOrClause(stmt.condition, state, hookState);
        if (stmt.incrementor) walkExpressionOrClause(stmt.incrementor, state, hookState);
      } else if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
        walkExpressionOrClause(stmt.initializer, state, hookState);
        walkExpressionOrClause(stmt.expression, state, hookState);
      } else {
        walkExpressionOrClause(stmt.expression, state, hookState);
      }
      const preLoop = cloneClockState(state);
      const loopState = cloneClockState(preLoop);
      analyzeStatement(stmt.statement, loopState, cloneClockState(hookState));
      assignClockState(
        state,
        ts.isDoStatement(stmt) ? loopState : joinClockStates([preLoop, loopState]),
      );
      return;
    }

    walkExpressionOrClause(stmt, state, hookState);
  }

  function analyzeStatements(statements, state, inheritedHookState) {
    const hookState = cloneClockState(inheritedHookState);
    for (const stmt of statements) {
      analyzeStatement(stmt, state, hookState);
    }
  }

  analyzeStatements(
    sourceFile.statements,
    { fakeTimers: false, systemTime: false },
    { fakeTimers: false, systemTime: false },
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

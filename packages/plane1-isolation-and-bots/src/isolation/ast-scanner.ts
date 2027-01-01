import ts from 'typescript';

export type ExtractedImportKind =
  | 'import'
  | 'export_from'
  | 'require'
  | 'create_require'
  | 'dynamic_import'
  | 'eval_or_function'
  | 'import_equals'
  | 'import_type'
  | 'reference';

export interface ExtractedSpecifier {
  specifier: string;
  kind: ExtractedImportKind;
  line: number;
  column: number;
  fileReference?: true;
  unresolved?: true;
}

export const UNRESOLVED_DYNAMIC_CREATE_REQUIRE_SENTINEL =
  '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__' as const;
export const UNRESOLVED_MODULE_LOAD_SENTINEL = '__UNRESOLVED_MODULE_LOAD__' as const;

const NODE_MODULE_SPECIFIERS = new Set(['module', 'node:module']);
const MAX_INLINE_EVAL_DEPTH = 2;

function getScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function getLineCol(sourceFile: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let cur = node;
  while (true) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

// Assignment patterns encode a default as `target = fallback`. Binding patterns
// instead expose the target directly on BindingElement.name.
function assignmentTarget(expression: ts.Expression): ts.Expression {
  const target = unwrapExpression(expression);
  return ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ? unwrapExpression(target.left)
    : target;
}

function resolveStringExpression(
  node: ts.Expression,
  constStrings: ReadonlyMap<string, string>,
  depth = 0,
): string | null {
  if (depth > 8) return null;
  const unwrapped = unwrapExpression(node);

  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  if (ts.isTemplateExpression(unwrapped)) {
    const parts = [unwrapped.head.text];
    for (const span of unwrapped.templateSpans) {
      const inner = resolveStringExpression(span.expression, constStrings, depth + 1);
      parts.push(inner ?? '${*}');
      parts.push(span.literal.text);
    }
    return parts.join('');
  }
  if (ts.isIdentifier(unwrapped)) {
    return constStrings.get(unwrapped.text) ?? null;
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = resolveStringExpression(unwrapped.left, constStrings, depth + 1);
    const right = resolveStringExpression(unwrapped.right, constStrings, depth + 1);
    if (left !== null || right !== null) {
      return `${left ?? '${*}'}${right ?? '${*}'}`;
    }
  }
  if (
    ts.isCallExpression(unwrapped) &&
    ts.isPropertyAccessExpression(unwrapped.expression) &&
    unwrapped.expression.name.text === 'join' &&
    ts.isArrayLiteralExpression(unwrapped.expression.expression)
  ) {
    const sep =
      unwrapped.arguments[0] !== undefined
        ? resolveStringExpression(unwrapped.arguments[0], constStrings, depth + 1)
        : ',';
    if (sep === null) return null;
    const elements: string[] = [];
    for (const el of unwrapped.expression.expression.elements) {
      if (ts.isExpression(el)) {
        elements.push(resolveStringExpression(el, constStrings, depth + 1) ?? '${*}');
      }
    }
    if (elements.length > 0) {
      return elements.join(sep);
    }
  }
  return null;
}

function resolveMemberKey(expression: ts.Expression, constStrings: ReadonlyMap<string, string>): string | null {
  const key = resolveStringExpression(expression, constStrings);
  return key?.includes('${*}') ? null : key;
}

function getLoaderMember(
  expression: ts.Expression,
  constStrings: ReadonlyMap<string, string>,
): { receiver: ts.Expression; key: string | null } | undefined {
  if (ts.isPropertyAccessExpression(expression)) {
    return { receiver: unwrapExpression(expression.expression), key: expression.name.text };
  }
  if (ts.isElementAccessExpression(expression)) {
    return {
      receiver: unwrapExpression(expression.expression),
      key: resolveMemberKey(expression.argumentExpression, constStrings),
    };
  }
}

function getFileUrlModuleArgument(
  expression: ts.Expression,
  pathToFileUrlBindings: ReadonlySet<string>,
  requireAliases: ReadonlySet<string>,
): ts.Expression | undefined {
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== 'href') return;
  const toFileUrl = unwrapExpression(expression.expression);
  if (!ts.isCallExpression(toFileUrl) || !ts.isIdentifier(toFileUrl.expression) ||
      !pathToFileUrlBindings.has(toFileUrl.expression.text) || !toFileUrl.arguments[0]) return;
  const resolve = unwrapExpression(toFileUrl.arguments[0]);
  if (!ts.isCallExpression(resolve) || !ts.isPropertyAccessExpression(resolve.expression)) return;
  const { expression: receiver, name } = resolve.expression;
  if (name.text !== 'resolve' || !ts.isIdentifier(receiver) ||
      (receiver.text !== 'require' && !requireAliases.has(receiver.text))) return;
  return resolve.arguments[0];
}

function collectEmbeddedStringLiterals(
  node: ts.Node,
  constStrings: ReadonlyMap<string, string>,
  out: string[],
): void {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (node.text.trim().length > 0) {
      out.push(node.text);
    }
    return;
  }
  if (ts.isTemplateExpression(node)) {
    const resolved = resolveStringExpression(node, constStrings);
    if (resolved) out.push(resolved);
    return;
  }
  ts.forEachChild(node, (child) => collectEmbeddedStringLiterals(child, constStrings, out));
}

interface LoaderBindings {
  constStrings: ReadonlyMap<string, string>;
  moduleNamespaces: ReadonlySet<string>;
  createRequireFns: ReadonlySet<string>;
  requireAliases: ReadonlySet<string>;
}

function isNodeModuleNamespaceExpr(expr: ts.Expression, bindings: LoaderBindings): boolean {
  const node = unwrapExpression(expr);
  if (ts.isIdentifier(node)) return bindings.moduleNamespaces.has(node.text);
  if (ts.isAwaitExpression(node)) return isNodeModuleNamespaceExpr(node.expression, bindings);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return isNodeModuleNamespaceExpr(node.right, bindings);
  }
  if (ts.isConditionalExpression(node)) {
    return isNodeModuleNamespaceExpr(node.whenTrue, bindings) || isNodeModuleNamespaceExpr(node.whenFalse, bindings);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.some((p) => ts.isSpreadAssignment(p) && isNodeModuleNamespaceExpr(p.expression, bindings));
  }
  const member = getLoaderMember(node, bindings.constStrings);
  if (member && (member.key === 'Module' || member.key === 'default')) {
    return isNodeModuleNamespaceExpr(member.receiver, bindings);
  }
  if (!ts.isCallExpression(node) || !node.arguments[0]) return false;
  const callee = unwrapExpression(node.expression);
  if (callee.kind !== ts.SyntaxKind.ImportKeyword &&
      !(ts.isIdentifier(callee) && (callee.text === 'require' || bindings.requireAliases.has(callee.text))) &&
      !isCreateRequireFactoryCall(callee, bindings)) return false;
  const spec = resolveStringExpression(node.arguments[0], bindings.constStrings);
  return spec !== null && NODE_MODULE_SPECIFIERS.has(spec);
}

function isCreateRequireFnExpr(expr: ts.Expression, bindings: LoaderBindings): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) return bindings.createRequireFns.has(unwrapped.text);
  const member = getLoaderMember(unwrapped, bindings.constStrings);
  return member?.key === 'createRequire' && isNodeModuleNamespaceExpr(member.receiver, bindings);
}

function isCreateRequireFactoryCall(expr: ts.Expression, bindings: LoaderBindings): boolean {
  const unwrapped = unwrapExpression(expr);
  return ts.isCallExpression(unwrapped) && isCreateRequireFnExpr(unwrapped.expression, bindings);
}

function isEvalOrFunctionCallee(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) {
    return callee.text === 'eval' || callee.text === 'Function';
  }
  if (ts.isParenthesizedExpression(callee)) {
    // Handles (0, eval)(...)
    if (
      ts.isBinaryExpression(callee.expression) &&
      callee.expression.operatorToken.kind === ts.SyntaxKind.CommaToken
    ) {
      return isEvalOrFunctionCallee(callee.expression.right);
    }
    return isEvalOrFunctionCallee(callee.expression);
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const name = callee.name.text;
    if (name === 'eval' || name === 'Function') {
      return true;
    }
  }
  return false;
}

function extractInternal(
  filePath: string,
  sourceText: string,
  inlineDepth: number,
): ExtractedSpecifier[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );

  const results: ExtractedSpecifier[] = [];
  const constStrings = new Map<string, string>();
  const createRequireFns = new Set<string>(['createRequire']);
  const moduleNamespaces = new Set<string>();
  const computedModuleKeys = new Set<ts.Expression>();
  const unresolvedModuleTargets = new Set<ts.Node>();
  const requireAliases = new Set<string>();
  const loaders = { constStrings, moduleNamespaces, createRequireFns, requireAliases };
  const pathToFileUrlBindings = new Set<string>();
  type PatternParameter = { index: number; pattern: ts.ObjectBindingPattern };
  const localParameters = new Map<string, PatternParameter[]>();
  // A file-wide value cache may only fold names that cannot be shadowed by another binding.
  const bindingCounts = new Map<string, number>();
  const countBindings = (node: ts.Node): void => {
    // Index only object parameters of direct local calls, including hoisted functions.
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
      const fn = ts.isFunctionDeclaration(node) ? node : node.initializer && unwrapExpression(node.initializer);
      if (fn && (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn))) {
        const name = node.name.text;
        fn.parameters.forEach(({ name: pattern }, index) => {
          if (!ts.isObjectBindingPattern(pattern)) return;
          const entries = localParameters.get(name) ?? [];
          entries.push({ index, pattern });
          localParameters.set(name, entries);
        });
      }
    }
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) ||
        ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node) || ts.isImportSpecifier(node) || ts.isImportClause(node) ||
        ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) &&
        node.name && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      bindingCounts.set(name, (bindingCounts.get(name) ?? 0) + 1);
    }
    ts.forEachChild(node, countBindings);
  };
  countBindings(sourceFile);

  for (const ref of sourceFile.referencedFiles) {
    const { line, column } = getLineCol(sourceFile, ref.pos);
    results.push({
      specifier: ref.fileName,
      kind: 'reference',
      fileReference: true,
      line,
      column,
    });
  }

  for (const ref of sourceFile.typeReferenceDirectives) {
    const { line, column } = getLineCol(sourceFile, ref.pos);
    results.push({
      specifier: ref.fileName,
      kind: 'reference',
      line,
      column,
    });
  }

  // Pass 1 (fixed-point): collect local strings, node:module namespaces (static & await import),
  // createRequire property reads / destructuring renames, and require aliases.
  let bindingChanged = true;
  for (let pass = 0; pass < 4 && bindingChanged; pass += 1) {
    bindingChanged = false;
    const addToSet = (set: Set<string>, name: string): void => {
      if (!set.has(name)) {
        set.add(name);
        bindingChanged = true;
      }
    };

    const recordAlias = (aliases: Set<string>, target: ts.Node): void => {
      if (ts.isIdentifier(target)) addToSet(aliases, target.text);
      else unresolvedModuleTargets.add(target);
    };

    const collectModuleBinding = (key: ts.PropertyName, target: ts.Node, source: 'module' | 'require'): void => {
      if (ts.isComputedPropertyName(key)) computedModuleKeys.add(key.expression);
      const name = ts.isComputedPropertyName(key) ? resolveMemberKey(key.expression, constStrings) : key.text;
      // A created require exposes resolve, but ordinary fields like cache and main are not loaders.
      if (source === 'require') {
        if (name === 'resolve') recordAlias(requireAliases, target);
        return;
      }
      if (name === 'createRequire') recordAlias(createRequireFns, target);
      // Node exposes the Module constructor (including createRequire) under both names.
      if (name === 'Module' || name === 'default') {
        collectModuleTarget(target, 'module');
      }
    };

    const collectModuleTarget = (pattern: ts.Node, source: 'module' | 'require'): void => {
      const aliases = source === 'module' ? moduleNamespaces : requireAliases;
      if (!ts.isObjectBindingPattern(pattern) && !ts.isObjectLiteralExpression(pattern)) {
        recordAlias(aliases, pattern);
        return;
      }
      const members = ts.isObjectBindingPattern(pattern) ? pattern.elements : pattern.properties;
      for (const member of members) {
        if (ts.isBindingElement(member)) {
          if (member.dotDotDotToken) recordAlias(aliases, member.name);
          else if (member.propertyName) collectModuleBinding(member.propertyName, member.name, source);
          else if (ts.isIdentifier(member.name)) collectModuleBinding(member.name, member.name, source);
        } else if (ts.isPropertyAssignment(member)) {
          collectModuleBinding(member.name, assignmentTarget(member.initializer), source);
        } else if (ts.isShorthandPropertyAssignment(member)) {
          collectModuleBinding(member.name, member.name, source);
        } else if (ts.isSpreadAssignment(member)) {
          recordAlias(aliases, unwrapExpression(member.expression));
        }
      }
    };

    const collectModuleParameters = (callee: ts.Expression, args: readonly ts.Expression[]): void => {
      const fn = unwrapExpression(callee);
      const bind = (pattern: ts.BindingName, index: number): void => {
        const arg = args[index];
        if (ts.isObjectBindingPattern(pattern) && arg && isNodeModuleNamespaceExpr(arg, loaders)) {
          collectModuleTarget(pattern, 'module');
        }
      };
      if (ts.isIdentifier(fn)) {
        for (const { pattern, index } of localParameters.get(fn.text) ?? []) bind(pattern, index);
      } else if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
        fn.parameters.forEach((param, index) => bind(param.name, index));
      }
    };

    const collectAssignment = (target: ts.Node, value: ts.Expression): void => {
      const rhs = unwrapExpression(value);
      if (isNodeModuleNamespaceExpr(rhs, loaders)) {
        collectModuleTarget(target, 'module');
      } else if (isCreateRequireFnExpr(rhs, loaders)) {
        recordAlias(createRequireFns, target);
      } else if (isCreateRequireFactoryCall(rhs, loaders) ||
          (ts.isIdentifier(rhs) && (rhs.text === 'require' || requireAliases.has(rhs.text)))) {
        collectModuleTarget(target, 'require');
      }
    };

    const collectBindings = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const modSpec = node.moduleSpecifier.text;
        if (NODE_MODULE_SPECIFIERS.has(modSpec) && node.importClause) {
          if (node.importClause.name) {
            addToSet(moduleNamespaces, node.importClause.name.text);
          }
          const bindings = node.importClause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) {
            addToSet(moduleNamespaces, bindings.name.text);
          } else if (bindings && ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              collectModuleBinding(el.propertyName ?? el.name, el.name, 'module');
            }
          }
        }
        const urlImports = node.importClause?.namedBindings;
        if ((modSpec === 'node:url' || modSpec === 'url') && urlImports && ts.isNamedImports(urlImports)) {
          for (const el of urlImports.elements) {
            if ((el.propertyName ?? el.name).text === 'pathToFileURL') addToSet(pathToFileUrlBindings, el.name.text);
          }
        }
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteral(node.moduleReference.expression) && NODE_MODULE_SPECIFIERS.has(node.moduleReference.expression.text)) {
        addToSet(moduleNamespaces, node.name.text);
      } else if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer) {
        const init = unwrapExpression(node.initializer);
        if (ts.isIdentifier(node.name) && ts.isVariableDeclarationList(node.parent) &&
            (node.parent.flags & ts.NodeFlags.Const) !== 0 && bindingCounts.get(node.name.text) === 1) {
          const resolvedStr = resolveStringExpression(init, constStrings);
          if (resolvedStr !== null && constStrings.get(node.name.text) !== resolvedStr) {
            constStrings.set(node.name.text, resolvedStr);
            bindingChanged = true;
          }
        }
        collectAssignment(node.name, init);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        collectAssignment(unwrapExpression(node.left), node.right);
      } else if (ts.isCallExpression(node)) {
        collectModuleParameters(node.expression, node.arguments);
        const callee = unwrapExpression(node.expression);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'then' && node.arguments[0]) {
          collectModuleParameters(node.arguments[0], [callee.expression]);
        }
      } else if (ts.isElementAccessExpression(node) && isNodeModuleNamespaceExpr(node.expression, loaders)) {
        computedModuleKeys.add(node.argumentExpression);
      }
      ts.forEachChild(node, collectBindings);
    };
    collectBindings(sourceFile);
  }

  // Resolve after binding collection so a later constant can prove a key safe.
  // An unknown node:module member can expose createRequire under any local alias.
  for (const key of computedModuleKeys) {
    if (resolveMemberKey(key, constStrings) === null) unresolvedModuleTargets.add(key);
  }
  for (const target of unresolvedModuleTargets) {
    const { line, column } = getLineCol(sourceFile, target.getStart(sourceFile));
    results.push({
      kind: 'create_require', specifier: UNRESOLVED_DYNAMIC_CREATE_REQUIRE_SENTINEL,
      line, column, unresolved: true,
    });
  }

  const inspectDynamicCodeString = (
    codeText: string,
    anchorNode: ts.Node,
  ): void => {
    const { line, column } = getLineCol(sourceFile, anchorNode.getStart(sourceFile));
    if (inlineDepth < MAX_INLINE_EVAL_DEPTH) {
      const nested = extractInternal(
        `${filePath}#inline-eval.ts`,
        codeText,
        inlineDepth + 1,
      );
      if (nested.length > 0) {
        for (const item of nested) {
          results.push({
            specifier: item.specifier,
            kind: 'eval_or_function',
            line,
            column,
          });
        }
        return;
      }
    }
    const quotedRegex = /['"`]([^'"`\r\n]{2,300})['"`]/g;
    let m: RegExpExecArray | null;
    while ((m = quotedRegex.exec(codeText)) !== null) {
      if (m[1]) {
        results.push({
          specifier: m[1],
          kind: 'eval_or_function',
          line,
          column,
        });
      }
    }
    results.push({
      specifier: codeText,
      kind: 'eval_or_function',
      line,
      column,
    });
  };

  const inspectLoader = (
    argument: ts.Expression, kind: 'dynamic_import' | 'require' | 'create_require', unknownMember = false,
  ): void => {
    const expression = unwrapExpression(argument);
    if (!unknownMember && ts.isConditionalExpression(expression)) {
      inspectLoader(expression.whenTrue, kind);
      inspectLoader(expression.whenFalse, kind);
      return;
    }
    const { line, column } = getLineCol(sourceFile, argument.getStart(sourceFile));
    const urlModule = kind === 'dynamic_import'
      ? getFileUrlModuleArgument(expression, pathToFileUrlBindings, requireAliases)
      : undefined;
    const specifier = unknownMember ? null : resolveStringExpression(urlModule ?? expression, constStrings);
    if (specifier !== null && !specifier.includes('${*}')) {
      results.push({ specifier, kind, line, column });
    } else if (kind === 'create_require') {
      const embedded: string[] = [];
      collectEmbeddedStringLiterals(argument, constStrings, embedded);
      for (const literal of embedded) results.push({ specifier: literal, kind, line, column });
      results.push({ specifier: UNRESOLVED_DYNAMIC_CREATE_REQUIRE_SENTINEL, kind, line, column, unresolved: true });
    } else {
      results.push({ specifier: specifier ?? UNRESOLVED_MODULE_LOAD_SENTINEL, kind, line, column, unresolved: true });
    }
  };

  // Pass 2: extract all static, dynamic, aliased createRequire, and eval/Function specifiers
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const { line, column } = getLineCol(sourceFile, node.moduleSpecifier.getStart(sourceFile));
      results.push({
        specifier: node.moduleSpecifier.text,
        kind: 'import',
        line,
        column,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const { line, column } = getLineCol(sourceFile, node.moduleSpecifier.getStart(sourceFile));
      results.push({
        specifier: node.moduleSpecifier.text,
        kind: 'export_from',
        line,
        column,
      });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      const expr = node.moduleReference.expression;
      const { line, column } = getLineCol(sourceFile, expr.getStart(sourceFile));
      results.push({
        specifier: expr.text,
        kind: 'import_equals',
        line,
        column,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const lit = node.argument.literal;
      const { line, column } = getLineCol(sourceFile, lit.getStart(sourceFile));
      results.push({
        specifier: lit.text,
        kind: 'import_type',
        line,
        column,
      });
    } else if (ts.isNewExpression(node)) {
      if (isEvalOrFunctionCallee(node.expression) && node.arguments) {
        for (const arg of node.arguments) {
          const code = resolveStringExpression(arg, constStrings);
          if (code !== null) {
            inspectDynamicCodeString(code, arg);
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      const callee = unwrapExpression(node.expression);
      const member = getLoaderMember(callee, constStrings);
      const receiver = member?.receiver ?? callee;

      if (callee.kind === ts.SyntaxKind.ImportKeyword && arg0) {
        inspectLoader(arg0, 'dynamic_import');
      } else if (arg0 && (!member || member.key === 'resolve' || member.key === null) &&
          ts.isIdentifier(receiver) && receiver.text === 'require') {
        inspectLoader(arg0, 'require', member?.key === null);
      } else if (arg0 && (!member || member.key === 'resolve' || member.key === null) &&
          ((ts.isIdentifier(receiver) && requireAliases.has(receiver.text)) ||
            isCreateRequireFactoryCall(receiver, loaders))) {
        inspectLoader(arg0, 'create_require', member?.key === null);
      } else if (isEvalOrFunctionCallee(callee)) {
        for (const arg of node.arguments) {
          const code = resolveStringExpression(arg, constStrings);
          if (code !== null) {
            inspectDynamicCodeString(code, arg);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return results;
}

/**
 * Parses TypeScript/JavaScript source with the real TypeScript AST parser and extracts
 * every module specifier from static imports, re-exports, require(), createRequire()
 * aliases (including namespace imports, await import('node:module'), property reads,
 * destructuring renames, and direct secondary calls), dynamic import() (with const/
 * template/concat folding), Function()/eval() code strings, import = require(),
 * TS import() type nodes, and triple-slash references.
 */
export function extractModuleSpecifiers(filePath: string, sourceText: string): ExtractedSpecifier[] {
  return extractInternal(filePath, sourceText, 0);
}

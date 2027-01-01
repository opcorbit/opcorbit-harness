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

function isNodeModuleImportOrRequireCall(
  expr: ts.Expression,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isAwaitExpression(unwrapped)) {
    return isNodeModuleImportOrRequireCall(unwrapped.expression, constStrings);
  }
  if (!ts.isCallExpression(unwrapped)) return false;
  const arg0 = unwrapped.arguments[0];
  if (!arg0) return false;
  const spec = resolveStringExpression(arg0, constStrings);
  if (!spec || !NODE_MODULE_SPECIFIERS.has(spec)) return false;

  if (unwrapped.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return true;
  }
  if (ts.isIdentifier(unwrapped.expression) && unwrapped.expression.text === 'require') {
    return true;
  }
  return false;
}

function isNodeModuleNamespaceExpr(
  expr: ts.Expression,
  moduleNamespaces: ReadonlySet<string>,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped) && moduleNamespaces.has(unwrapped.text)) {
    return true;
  }
  return isNodeModuleImportOrRequireCall(unwrapped, constStrings);
}

function isCreateRequireFnExpr(
  expr: ts.Expression,
  createRequireFns: ReadonlySet<string>,
  moduleNamespaces: ReadonlySet<string>,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped) && createRequireFns.has(unwrapped.text)) {
    return true;
  }
  const member = getLoaderMember(unwrapped, constStrings);
  return member?.key === 'createRequire' &&
    isNodeModuleNamespaceExpr(member.receiver, moduleNamespaces, constStrings);
}

function isCreateRequireFactoryCall(
  expr: ts.Expression,
  createRequireFns: ReadonlySet<string>,
  moduleNamespaces: ReadonlySet<string>,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (!ts.isCallExpression(unwrapped)) return false;
  return isCreateRequireFnExpr(
    unwrapped.expression,
    createRequireFns,
    moduleNamespaces,
    constStrings,
  );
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
  const requireAliases = new Set<string>();
  const pathToFileUrlBindings = new Set<string>();
  // A file-wide value cache may only fold names that cannot be shadowed by another binding.
  const bindingCounts = new Map<string, number>();
  const countBindings = (node: ts.Node): void => {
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

    const collectModuleBinding = (key: ts.PropertyName, target: ts.Node): void => {
      if (ts.isComputedPropertyName(key)) computedModuleKeys.add(key.expression);
      const name = ts.isComputedPropertyName(key) ? resolveMemberKey(key.expression, constStrings) : key.text;
      if (name === 'createRequire' && ts.isIdentifier(target)) addToSet(createRequireFns, target.text);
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
              const orig = el.propertyName ? el.propertyName.text : el.name.text;
              if (orig === 'createRequire') {
                addToSet(createRequireFns, el.name.text);
              }
            }
          }
        }
        const urlImports = node.importClause?.namedBindings;
        if ((modSpec === 'node:url' || modSpec === 'url') && urlImports && ts.isNamedImports(urlImports)) {
          for (const el of urlImports.elements) {
            if ((el.propertyName ?? el.name).text === 'pathToFileURL') addToSet(pathToFileUrlBindings, el.name.text);
          }
        }
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpression(node.initializer);
        if (ts.isIdentifier(node.name)) {
          if (ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0 &&
              bindingCounts.get(node.name.text) === 1) {
            const resolvedStr = resolveStringExpression(init, constStrings);
            if (resolvedStr !== null && constStrings.get(node.name.text) !== resolvedStr) {
              constStrings.set(node.name.text, resolvedStr);
              bindingChanged = true;
            }
          }
          if (
            isCreateRequireFactoryCall(init, createRequireFns, moduleNamespaces, constStrings)
          ) {
            addToSet(requireAliases, node.name.text);
          } else if (
            ts.isIdentifier(init) &&
            (init.text === 'require' || requireAliases.has(init.text))
          ) {
            addToSet(requireAliases, node.name.text);
          } else if (
            isCreateRequireFnExpr(init, createRequireFns, moduleNamespaces, constStrings)
          ) {
            addToSet(createRequireFns, node.name.text);
          } else if (isNodeModuleNamespaceExpr(init, moduleNamespaces, constStrings)) {
            addToSet(moduleNamespaces, node.name.text);
          }
        } else if (ts.isObjectBindingPattern(node.name) &&
            isNodeModuleNamespaceExpr(init, moduleNamespaces, constStrings)) {
          for (const el of node.name.elements) {
            if (el.propertyName) collectModuleBinding(el.propertyName, el.name);
            else if (ts.isIdentifier(el.name)) collectModuleBinding(el.name, el.name);
          }
        }
      } else if (ts.isElementAccessExpression(node) &&
          isNodeModuleNamespaceExpr(node.expression, moduleNamespaces, constStrings)) {
        computedModuleKeys.add(node.argumentExpression);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isObjectLiteralExpression(node.left) && isNodeModuleNamespaceExpr(node.right, moduleNamespaces, constStrings)) {
        for (const prop of node.left.properties) {
          if (ts.isPropertyAssignment(prop)) collectModuleBinding(prop.name, prop.initializer);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const rhs = unwrapExpression(node.right);
        if (isCreateRequireFactoryCall(rhs, createRequireFns, moduleNamespaces, constStrings)) {
          addToSet(requireAliases, node.left.text);
        } else if (
          isCreateRequireFnExpr(rhs, createRequireFns, moduleNamespaces, constStrings)
        ) {
          addToSet(createRequireFns, node.left.text);
        } else if (isNodeModuleNamespaceExpr(rhs, moduleNamespaces, constStrings)) {
          addToSet(moduleNamespaces, node.left.text);
        }
      }
      ts.forEachChild(node, collectBindings);
    };
    collectBindings(sourceFile);
  }

  // Resolve after binding collection so a later constant can prove a key safe.
  // An unknown node:module member can expose createRequire under any local alias.
  for (const key of computedModuleKeys) {
    if (resolveMemberKey(key, constStrings) !== null) continue;
    const { line, column } = getLineCol(sourceFile, key.getStart(sourceFile));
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
            isCreateRequireFactoryCall(receiver, createRequireFns, moduleNamespaces, constStrings))) {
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

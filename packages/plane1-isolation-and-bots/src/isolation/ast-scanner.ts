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
}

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

function resolveStringExpression(
  node: ts.Expression,
  constStrings: ReadonlyMap<string, string>,
  depth = 0,
): string | null {
  if (depth > 8) return null;

  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return resolveStringExpression(node.expression, constStrings, depth + 1);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    const parts = [node.head.text];
    for (const span of node.templateSpans) {
      const inner = resolveStringExpression(span.expression, constStrings, depth + 1);
      parts.push(inner ?? '${*}');
      parts.push(span.literal.text);
    }
    return parts.join('');
  }
  if (ts.isIdentifier(node)) {
    return constStrings.get(node.text) ?? null;
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = resolveStringExpression(node.left, constStrings, depth + 1);
    const right = resolveStringExpression(node.right, constStrings, depth + 1);
    if (left !== null || right !== null) {
      return `${left ?? '${*}'}${right ?? '${*}'}`;
    }
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'join' &&
    ts.isArrayLiteralExpression(node.expression.expression)
  ) {
    const sep =
      node.arguments[0] !== undefined
        ? (resolveStringExpression(node.arguments[0], constStrings, depth + 1) ?? ',')
        : ',';
    const elements: string[] = [];
    for (const el of node.expression.expression.elements) {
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

function isCreateRequireFactoryCall(
  expr: ts.Expression,
  createRequireFns: ReadonlySet<string>,
  moduleNamespaces: ReadonlySet<string>,
): boolean {
  if (!ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  if (ts.isIdentifier(callee) && createRequireFns.has(callee.text)) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'createRequire'
  ) {
    if (ts.isIdentifier(callee.expression) && moduleNamespaces.has(callee.expression.text)) {
      return true;
    }
    // Also catch require('node:module').createRequire(...)
    if (
      ts.isCallExpression(callee.expression) &&
      ts.isIdentifier(callee.expression.expression) &&
      callee.expression.expression.text === 'require' &&
      callee.expression.arguments[0] &&
      ts.isStringLiteral(callee.expression.arguments[0]) &&
      NODE_MODULE_SPECIFIERS.has(callee.expression.arguments[0].text)
    ) {
      return true;
    }
  }
  return false;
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
  const requireAliases = new Set<string>();

  for (const ref of sourceFile.referencedFiles) {
    const { line, column } = getLineCol(sourceFile, ref.pos);
    results.push({
      specifier: ref.fileName,
      kind: 'reference',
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

  // Pass 1: collect local string bindings, module/createRequire imports, and require aliases
  const collectBindings = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const modSpec = node.moduleSpecifier.text;
      if (NODE_MODULE_SPECIFIERS.has(modSpec) && node.importClause) {
        if (node.importClause.name) {
          moduleNamespaces.add(node.importClause.name.text);
        }
        const bindings = node.importClause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          moduleNamespaces.add(bindings.name.text);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'createRequire') {
              createRequireFns.add(el.name.text);
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        const init = node.initializer;
        const resolvedStr = resolveStringExpression(init, constStrings);
        if (resolvedStr !== null) {
          constStrings.set(node.name.text, resolvedStr);
        }
        if (isCreateRequireFactoryCall(init, createRequireFns, moduleNamespaces)) {
          requireAliases.add(node.name.text);
        } else if (ts.isIdentifier(init) && (init.text === 'require' || requireAliases.has(init.text))) {
          requireAliases.add(node.name.text);
        } else if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          init.expression.text === 'require' &&
          init.arguments[0] &&
          ts.isStringLiteral(init.arguments[0]) &&
          NODE_MODULE_SPECIFIERS.has(init.arguments[0].text)
        ) {
          moduleNamespaces.add(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        const init = node.initializer;
        const isModuleObj =
          (ts.isIdentifier(init) && moduleNamespaces.has(init.text)) ||
          (ts.isCallExpression(init) &&
            ts.isIdentifier(init.expression) &&
            init.expression.text === 'require' &&
            init.arguments[0] &&
            ts.isStringLiteral(init.arguments[0]) &&
            NODE_MODULE_SPECIFIERS.has(init.arguments[0].text));
        if (isModuleObj) {
          for (const el of node.name.elements) {
            const prop = el.propertyName
              ? ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : null
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
            if (prop === 'createRequire' && ts.isIdentifier(el.name)) {
              createRequireFns.add(el.name.text);
            }
          }
        }
      }
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sourceFile);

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
    // Also check raw string tokens inside eval/Function bodies (e.g., template-interpolated paths)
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
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && arg0) {
        const val = resolveStringExpression(arg0, constStrings);
        if (val !== null) {
          const { line, column } = getLineCol(sourceFile, arg0.getStart(sourceFile));
          results.push({
            specifier: val,
            kind: 'dynamic_import',
            line,
            column,
          });
        }
      } else if (
        arg0 &&
        ((ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
          (ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === 'require' &&
            node.expression.name.text === 'resolve'))
      ) {
        const val = resolveStringExpression(arg0, constStrings);
        if (val !== null) {
          const { line, column } = getLineCol(sourceFile, arg0.getStart(sourceFile));
          results.push({
            specifier: val,
            kind: 'require',
            line,
            column,
          });
        }
      } else if (
        arg0 &&
        ((ts.isIdentifier(node.expression) && requireAliases.has(node.expression.text)) ||
          (ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            requireAliases.has(node.expression.expression.text) &&
            node.expression.name.text === 'resolve') ||
          isCreateRequireFactoryCall(node.expression, createRequireFns, moduleNamespaces))
      ) {
        const val = resolveStringExpression(arg0, constStrings);
        if (val !== null) {
          const { line, column } = getLineCol(sourceFile, arg0.getStart(sourceFile));
          results.push({
            specifier: val,
            kind: 'create_require',
            line,
            column,
          });
        }
      } else if (isEvalOrFunctionCallee(node.expression)) {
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
 * aliases, dynamic import() (with const/template/concat folding), Function()/eval()
 * code strings, import = require(), TS import() type nodes, and triple-slash references.
 */
export function extractModuleSpecifiers(filePath: string, sourceText: string): ExtractedSpecifier[] {
  return extractInternal(filePath, sourceText, 0);
}

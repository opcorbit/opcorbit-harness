import ts from 'typescript';

export type ExtractedImportKind =
  | 'import'
  | 'export_from'
  | 'require'
  | 'dynamic_import'
  | 'import_equals'
  | 'import_type'
  | 'reference';

export interface ExtractedSpecifier {
  specifier: string;
  kind: ExtractedImportKind;
  line: number;
  column: number;
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function extractStringLikeValue(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    const parts = [node.head.text];
    for (const span of node.templateSpans) {
      parts.push('${*}');
      parts.push(span.literal.text);
    }
    return parts.join('');
  }
  return null;
}

function getLineCol(sourceFile: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

/**
 * Parses TypeScript/JavaScript source with the real TypeScript AST parser and extracts
 * every module specifier from static imports, re-exports, require(), dynamic import(),
 * import = require(), TS import() type nodes, and triple-slash references.
 */
export function extractModuleSpecifiers(filePath: string, sourceText: string): ExtractedSpecifier[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );

  const results: ExtractedSpecifier[] = [];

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
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const val = extractStringLikeValue(arg0);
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
          (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
          (ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === 'require' &&
            node.expression.name.text === 'resolve')
        ) {
          const val = extractStringLikeValue(arg0);
          if (val !== null) {
            const { line, column } = getLineCol(sourceFile, arg0.getStart(sourceFile));
            results.push({
              specifier: val,
              kind: 'require',
              line,
              column,
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return results;
}

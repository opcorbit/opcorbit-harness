/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as Browser from '../../../app/cockpit/batch-issues/client-types.js';
import type * as Port from '../src/server/service-port.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const browserTypes = join(root, 'app/cockpit/batch-issues/client-types.ts');
const engineSrc = process.env.MIP_PARITY_ENGINE_SRC ?? fileURLToPath(new URL('../src', import.meta.url));
const engineTypes = join(engineSrc, 'client-types.ts');
const servicePort = fileURLToPath(new URL('../src/server/service-port.ts', import.meta.url));
const engineService = join(engineSrc, 'pipeline-service.ts');

function parse(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
}

function exportedTypeNames(file: ts.SourceFile): string[] {
  return file.statements.flatMap((node) =>
    (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
    node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ? [node.name.text] : [],
  );
}

function assertAssignments(left: string, right: string, names: string[], checkService?: 'raw' | 'adapter'): void {
  const virtual = join(dirname(servicePort), '__mip_typecheck__.ts');
  const content = [
    `import type * as Left from ${JSON.stringify(left)};`,
    `import * as Right from ${JSON.stringify(right)};`,
    'type Assert<T extends true> = T;',
    'type Both<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;',
    ...names.map((name) => `type ${name} = Assert<Both<Left.${name}, Right.${name}>>;`),
    ...(checkService ? [
      `import type { PipelineService } from ${JSON.stringify(engineService)};`,
      'declare const service: PipelineService;',
      checkService === 'raw' ? 'const compatible: Right.MipServicePort = service;'
        : 'const compatible: Right.MipServicePort = Right.bindMipServicePort(service);',
    ] : []),
  ].join('\n');
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (name, target, ...args) => name === virtual
    ? ts.createSourceFile(name, content, target, true)
    : getSourceFile(name, target, ...args);
  host.fileExists = (name) => name === virtual || fileExists(name);
  host.readFile = (name) => name === virtual ? content : readFile(name);
  const program = ts.createProgram([virtual], options, host);
  // Package dependencies can have their own diagnostics. Compare the types at the assignability site.
  const source = program.getSourceFile(virtual)!;
  const diagnostics = program.getSemanticDiagnostics(source);
  expect(diagnostics.map((diagnostic) => ({
    assertion: diagnostic.start === undefined ? undefined : content.split('\n')[
      source.getLineAndCharacterOfPosition(diagnostic.start).line
    ],
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  }))).toEqual([]);
}

describe('MIP browser DTO isolation and parity', () => {
  it('has no imports, re-exports, triple-slash references, runtime declarations or import-type queries', () => {
    const source = parse(browserTypes);
    const forbidden: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isImportTypeNode(node) || ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) ||
          ts.isExportDeclaration(node) || ts.isTypeQueryNode(node)) {
        forbidden.push(node.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(forbidden).toEqual([]);
    expect(source.referencedFiles).toEqual([]);
    expect(source.typeReferenceDirectives).toEqual([]);
    expect(source.libReferenceDirectives).toEqual([]);
    expect(source.statements.every((node) => ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))).toBe(true);
  });

  it('typechecks every exported DTO bidirectionally against the standalone service port', () => {
    expectTypeOf<Browser.HumanApprovalReceipt>().toEqualTypeOf<Port.HumanApprovalReceipt>();
    expectTypeOf<Browser.MipHealthResponse>().toEqualTypeOf<Port.MipHealthResponse>();
    expectTypeOf<Browser.BatchExecutionPlan>().toEqualTypeOf<Port.BatchExecutionPlan>();
    expectTypeOf<Parameters<Port.MipServicePort['runTriage']>[0]['config']>()
      .toEqualTypeOf<Partial<Browser.TriageRulesConfig> | undefined>();
    const names = exportedTypeNames(parse(browserTypes));
    expect(exportedTypeNames(parse(servicePort)).filter((name) => name !== 'MipServicePort').sort()).toEqual([...names].sort());
    assertAssignments(browserTypes, servicePort, names);
  });

  it.skipIf(!existsSync(engineTypes))('typechecks the combined-package operation DTOs in both directions', () => {
    const names = exportedTypeNames(parse(browserTypes)).filter((name) => name !== 'MipHealthResponse');
    expect(exportedTypeNames(parse(engineTypes))).toEqual(expect.arrayContaining(names));
    assertAssignments(engineTypes, browserTypes, names);
  });

  it.skipIf(!existsSync(engineTypes))('typechecks the combined-package health DTO in both directions', () => {
    assertAssignments(engineTypes, browserTypes, ['MipHealthResponse']);
  });

  it.skipIf(!existsSync(engineService))('binds the combined-package PipelineService through the strict adapter', () => {
    assertAssignments(browserTypes, servicePort, [], 'adapter');
  });

  it.skipIf(!existsSync(engineService))('assigns the combined-package PipelineService to MipServicePort', () => {
    assertAssignments(browserTypes, servicePort, [], 'raw');
  });
});

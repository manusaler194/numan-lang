import { tokenize } from './lexer.mjs';
import { parse } from './parser.mjs';
import { analyze } from './analyzer.mjs';
import { emitWasm } from './wasm.mjs';

/**
 * Resolves `import` declarations recursively using a caller-supplied `readFile(path)` function.
 * Remains 100% browser-compatible (works with `fs.readFileSync` in Node or `fetch` in browsers).
 * @param {string} entryPath
 * @param {(p: string) => string} readFile
 * @param {(from: string, rel: string) => string} resolvePath
 */
export function bundleNumanAst(entryPath, readFile, resolvePath) {
  const visited = new Set();
  const visiting = new Set();
  const merged = {
    imports: [],
    externs: [],
    styles: [],
    states: [],
    functions: [],
    components: [],
    structs: [],
    enums: [],
    invariants: [],
    persists: [],
    migrations: [],
    tests: [],
    agentActions: [],
    budget: null,
    historyLimit: 0,
    widget: null,
    view: null
  };

  let entrySource = '';

  const visit = (filePath, isEntry) => {
    if (visiting.has(filePath)) {
      throw new Error(`Circular import detected: ${filePath}`);
    }
    if (visited.has(filePath)) return;
    visiting.add(filePath);

    const src = readFile(filePath);
    if (isEntry) entrySource = src;
    const ast = parse(tokenize(src), src);

    for (const imp of ast.imports) {
      const target = resolvePath(filePath, imp.path);
      visit(target, false);
    }

    visiting.delete(filePath);
    visited.add(filePath);

    merged.externs.push(...ast.externs);
    merged.styles.push(...ast.styles);
    merged.enums.push(...ast.enums);
    merged.structs.push(...ast.structs);
    merged.states.push(...ast.states);
    merged.functions.push(...ast.functions);
    merged.components.push(...ast.components);
    merged.invariants.push(...ast.invariants);
    merged.persists.push(...ast.persists);
    merged.migrations.push(...ast.migrations);
    merged.tests.push(...ast.tests);
    merged.agentActions.push(...ast.agentActions);
    if (ast.budget) merged.budget = ast.budget;
    if (ast.historyLimit > merged.historyLimit) merged.historyLimit = ast.historyLimit;
    if (isEntry) {
      merged.widget = ast.widget;
      merged.view = ast.view;
    }
  };

  visit(entryPath, true);
  return { ast: merged, entrySource };
}

/**
 * Parses and analyzes Volt source code without emitting Wasm.
 * 100% browser-compatible (zero Node.js dependencies).
 * @param {string} source
 */
export function analyzeNuman(source) {
  const tokens = tokenize(source);
  const ast = parse(tokens, source);
  return analyze(ast, source);
}

/**
 * Compiles Volt source code into a WebAssembly binary.
 * 100% browser-compatible (zero Node.js dependencies).
 * @param {string} source
 * @returns {Uint8Array}
 */
export function compileNuman(source) {
  const ir = analyzeNuman(source);
  return emitWasm(ir);
}

/**
 * Compiles Volt source code and returns both the Wasm binary and metadata (IR).
 * @param {string} source
 * @returns {{ wasm: Uint8Array, ir: ReturnType<typeof analyze> }}
 */
export function compileNumanWithMeta(source) {
  const ir = analyzeNuman(source);
  const wasm = emitWasm(ir);
  return { wasm, ir };
}

/**
 * Compiles an entry `.volt` file with `import` resolution.
 */
export function compileNumanProject(entryPath, readFile, resolvePath) {
  const { ast, entrySource } = bundleNumanAst(entryPath, readFile, resolvePath);
  const ir = analyze(ast, entrySource);
  const wasm = emitWasm(ir);
  return { wasm, ir };
}

function numanTypeToJsonSchema(varType) {
  if (varType === 'i32') return { type: 'integer' };
  if (varType === 'f64') return { type: 'number' };
  if (varType === 'bool') return { type: 'boolean' };
  if (varType === 'str') return { type: 'string' };
  return { type: 'string' };
}

function numanTypeToTs(varType) {
  if (varType === 'i32' || varType === 'f64') return 'number';
  if (varType === 'bool') return 'boolean';
  if (varType === 'str') return 'string';
  if (varType === 'void') return 'void';
  return 'unknown';
}

/**
 * Generates WebMCP-compatible tool descriptors from `agent action` declarations (I18).
 * @param {ReturnType<typeof analyze>} ir
 */
export function getWebMcpTools(ir) {
  return (ir.agentActions || []).map((act) => {
    const properties = {};
    const required = [];
    for (const p of act.params) {
      properties[p.name] = numanTypeToJsonSchema(p.varType);
      required.push(p.name);
    }
    return {
      name: act.fnName,
      description: act.description,
      requiresConfirmation: Boolean(act.requiresConfirmation),
      inputSchema: {
        type: 'object',
        properties,
        required
      }
    };
  });
}

/**
 * Generates TypeScript `.d.ts` declarations for a compiled Volt Web Component (H6).
 * @param {ReturnType<typeof analyze>} ir
 * @param {string} tagName
 */
export function generateTypeDeclarations(ir, tagName) {
  const fnLines = [];
  for (const fn of ir.functions.values()) {
    if (fn.name.startsWith('__') || fn.isWorker) continue;
    const params = fn.params.map((p) => `${p.name}: ${numanTypeToTs(p.varType)}`).join(', ');
    fnLines.push(`  ${fn.name}(${params}): ${numanTypeToTs(fn.returnType)};`);
  }
  const toolsJson = JSON.stringify(getWebMcpTools(ir), null, 2);
  return `// Generated by NUMAN Compiler (--target web-component)
export interface NumanExports {
${fnLines.join('\n')}
}

export interface NumanAgentTool {
  name: string;
  description: string;
  requiresConfirmation: boolean;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: string }>;
    required: string[];
  };
}

export interface NumanMountedApp {
  exports: NumanExports;
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  preview(fnName: keyof NumanExports, ...args: unknown[]): { ok: boolean; error: { message: string } | null; domOps: number };
  getAgentTools(): NumanAgentTool[];
}

export declare const AGENT_TOOLS: NumanAgentTool[];

export declare class NumanWidget extends HTMLElement {
  getAgentTools(): NumanAgentTool[];
}

declare global {
  interface HTMLElementTagNameMap {
    '${tagName}': NumanWidget;
  }
}

/* Embedded WebMCP schema:
${toolsJson}
*/
`;
}

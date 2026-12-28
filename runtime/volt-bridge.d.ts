export interface VoltPanicInfo {
  code: number;
  line: number;
  a?: number;
  b?: number;
  message: string;
}

export interface VoltMountOptions {
  onPanic?: (info: VoltPanicInfo) => void;
  onEvent?: (event: { ok: boolean; fn: string; args: unknown[]; error?: VoltPanicInfo }) => void;
  extern?: Record<string, (...args: any[]) => any>;
  storage?: Record<string, string>;
}

export interface VoltStats {
  liveHeapBytes: number;
  activeNodes: number;
  freeNodeIds: number;
  undoDepth: number;
  redoDepth: number;
}

export interface VoltInstance {
  exports: WebAssembly.Exports & Record<string, (...args: any[]) => any>;
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  getReplayLog(): Array<{ fn: string; args: unknown[] }>;
  preview(fnName: string, ...args: any[]): { ok: boolean; error: VoltPanicInfo | null; domOps: number };
  getStats(): VoltStats;
}

export function mountVolt(
  wasmUrl: string,
  rootElement: Element | ShadowRoot,
  options?: VoltMountOptions
): Promise<VoltInstance>;

export function mountVoltBytes(
  wasmBytes: Uint8Array,
  rootElement: Element | ShadowRoot,
  options?: VoltMountOptions
): Promise<VoltInstance>;

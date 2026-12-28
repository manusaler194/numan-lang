export interface NumanPanicInfo {
  code: number;
  line: number;
  a?: number;
  b?: number;
  message: string;
}

export interface NumanMountOptions {
  onPanic?: (info: NumanPanicInfo) => void;
  onEvent?: (event: { ok: boolean; fn: string; args: unknown[]; error?: NumanPanicInfo }) => void;
  extern?: Record<string, (...args: any[]) => any>;
  storage?: Record<string, string>;
  storagePrefix?: string;
  allow?: string | string[];
  maxTimers?: number;
  maxWorkers?: number;
  minTimerMs?: number;
}

export interface NumanStats {
  liveHeapBytes: number;
  activeNodes: number;
  freeNodeIds: number;
  undoDepth: number;
  redoDepth: number;
}

export interface NumanInstance {
  exports: WebAssembly.Exports & Record<string, (...args: any[]) => any>;
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  getReplayLog(): Array<{ fn: string; args: unknown[] }>;
  preview(fnName: string, ...args: any[]): { ok: boolean; error: NumanPanicInfo | null; domOps: number };
  getStats(): NumanStats;
}

export function mountNuman(
  wasmUrl: string,
  rootElement: Element | ShadowRoot,
  options?: NumanMountOptions
): Promise<NumanInstance>;

export function mountNumanBytes(
  wasmBytes: Uint8Array,
  rootElement: Element | ShadowRoot,
  options?: NumanMountOptions
): Promise<NumanInstance>;

/**
 * Opt-in resolver profiler (`CODEGRAPH_RESOLVE_PROFILE=1`).
 *
 * Each isolate (main thread or resolver worker) accumulates per-bucket and
 * per-stage timings. Workers drain their accumulator into every admission
 * result; the main thread merges and prints a summary after reference-batches.
 */
import { performance } from 'node:perf_hooks';
import * as v8 from 'node:v8';

export interface ProfileCell { n: number; ms: number }
export interface ResolveProfile {
  buckets: Record<string, ProfileCell>;
  stages: Record<string, ProfileCell>;
  names: Record<string, ProfileCell>;
  maxHeapMB: number;
}

export const RESOLVE_PROFILE_ENABLED = process.env.CODEGRAPH_RESOLVE_PROFILE === '1';

const NAME_FLUSH_MIN_MS = 1;

let current: ResolveProfile = empty();

function empty(): ResolveProfile {
  return { buckets: {}, stages: {}, names: {}, maxHeapMB: 0 };
}

function add(map: Record<string, ProfileCell>, key: string, ms: number, n = 1): void {
  const cell = map[key];
  if (cell) {
    cell.n += n;
    cell.ms += ms;
  } else {
    map[key] = { n, ms };
  }
}

export function refShape(name: string): string {
  if (/\/\d+$/.test(name)) return 'ctor';
  if (name.includes('().')) return 'chain';
  if (name.includes('.')) return 'member';
  if (name.includes('::')) return 'qualified';
  return 'bare';
}

function nameKey(kind: string, name: string): string {
  const shape = refShape(name);
  if (shape === 'member' || shape === 'chain') {
    return `${kind}|${shape}|.${name.slice(name.lastIndexOf('.') + 1)}`;
  }
  return `${kind}|${shape}|${name}`;
}

export function recordRef(
  kind: string,
  name: string,
  outcome: string,
  resolvedBy: string,
  ms: number,
): void {
  add(current.buckets, `${kind}|${refShape(name)}|${outcome}|${resolvedBy}`, ms);
  add(current.names, nameKey(kind, name), ms);
}

export function timeStage<T>(stage: string, fn: () => T): T {
  if (!RESOLVE_PROFILE_ENABLED) return fn();
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    add(current.stages, stage, performance.now() - t0);
  }
}

/** Snapshot and reset this isolate's accumulator (names below threshold are dropped). */
export function drainProfile(): ResolveProfile {
  const heapMB = v8.getHeapStatistics().used_heap_size / 1048576;
  const out = current;
  out.maxHeapMB = Math.max(out.maxHeapMB, heapMB);
  const names: Record<string, ProfileCell> = {};
  for (const [k, v] of Object.entries(out.names)) if (v.ms >= NAME_FLUSH_MIN_MS) names[k] = v;
  out.names = names;
  current = empty();
  return out;
}

export function mergeProfile(into: ResolveProfile, from: ResolveProfile | undefined): void {
  if (!from) return;
  for (const [k, v] of Object.entries(from.buckets)) add(into.buckets, k, v.ms, v.n);
  for (const [k, v] of Object.entries(from.stages)) add(into.stages, k, v.ms, v.n);
  for (const [k, v] of Object.entries(from.names)) add(into.names, k, v.ms, v.n);
  into.maxHeapMB = Math.max(into.maxHeapMB, from.maxHeapMB);
}

export function newProfile(): ResolveProfile {
  return empty();
}

export function formatProfile(p: ResolveProfile, top = 40): string {
  const fmt = (title: string, map: Record<string, ProfileCell>, limit: number) => {
    const rows = Object.entries(map).sort((a, b) => b[1].ms - a[1].ms).slice(0, limit);
    const total = Object.values(map).reduce((s, c) => s + c.ms, 0);
    const lines = rows.map(([k, c]) =>
      `  ${(c.ms / 1000).toFixed(1).padStart(8)}s ${((c.ms / Math.max(total, 1)) * 100).toFixed(1).padStart(5)}% ` +
      `n=${String(c.n).padStart(9)} avg=${((c.ms / c.n) * 1000).toFixed(1).padStart(8)}us  ${k}`);
    return `[resolve-profile] ${title} (total ${(total / 1000).toFixed(1)}s cpu)\n${lines.join('\n')}`;
  };
  return [
    fmt('buckets kind|shape|outcome|resolvedBy', p.buckets, top),
    fmt('stages', p.stages, 30),
    fmt('names kind|shape|name', p.names, top),
    `[resolve-profile] worker maxHeapMB=${p.maxHeapMB.toFixed(0)}`,
  ].join('\n');
}

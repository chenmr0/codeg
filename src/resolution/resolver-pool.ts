/**
 * Read-only worker pool for reference resolution.
 *
 * A database batch is split into contiguous chunks. Workers may finish out of
 * order, but results are concatenated in original chunk order and all database
 * writes remain on the main thread. A worker failure rejects the whole batch;
 * the caller then resolves that untouched batch sequentially.
 */

import { Worker } from 'worker_threads';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Edge, UnresolvedReference } from '../types';
import { memoryBudgetBytes } from './memory-budget';
import type { ResolvedRef, UnresolvedRef } from './types';
import { languageScopeWorkerEnv } from '../extraction/language-scope';
import { mergeProfile, newProfile, type ResolveProfile } from './resolve-profile';

export interface ResolverAdmissionResult {
  resolved: ResolvedRef[];
  unresolved: UnresolvedRef[];
  discardedRowIds: number[];
  discardedLegacy?: UnresolvedRef[];
  deferredChain: UnresolvedRef[];
  byMethod: Record<string, number>;
  profile?: ResolveProfile;
}

export interface SynthPassResult {
  edges: Edge[];
  ms: number;
}

interface PoolWorker {
  worker: Worker;
  ready: Promise<void>;
  busy: number;
  retired?: boolean;
}

interface Waiter {
  resolve: (result: ResolverAdmissionResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SynthWaiter {
  member: PoolWorker;
  resolve: (result: SynthPassResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface QueuedTask {
  chunk: UnresolvedReference[];
  resolve: (result: ResolverAdmissionResult) => void;
  reject: (error: Error) => void;
}

const MAX_AUTOMATIC_WORKERS = 6;
const MAX_EXPLICIT_WORKERS = 16;
const MIN_PARALLEL_BATCH = 1_000;
const RESOLUTION_CHUNK_SIZE = 500;
const DEFAULT_TASK_TIMEOUT_MS = 180_000;

/** Minimum pending-reference count before pool startup is worth its cost. */
export function minRefsForResolverPool(): number {
  const raw = process.env.CODEGRAPH_PARALLEL_RESOLVE_MIN;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 150_000;
}

/** Worker task timeout; timeout only triggers a whole-batch sequential retry. */
function resolverTaskTimeoutMs(): number {
  const raw = process.env.CODEGRAPH_RESOLVE_TASK_TIMEOUT_MS;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_TASK_TIMEOUT_MS;
}

/**
 * Resolve pool size from CPU and memory headroom.
 *
 * Returns null when fewer than two workers are safe or useful. Inputs are
 * explicit so the policy is deterministic and unit-testable.
 */
export function resolveResolverPoolSize(options: {
  explicit?: string;
  availableParallelism: number;
  availableMemoryBytes: number;
  databaseSizeBytes: number;
}): number | null {
  if (options.explicit !== undefined && options.explicit !== '') {
    const parsed = Number.parseInt(options.explicit, 10);
    if (Number.isFinite(parsed)) {
      if (parsed <= 0) return null;
      return Math.min(Math.floor(parsed), MAX_EXPLICIT_WORKERS);
    }
  }

  // Keep one CPU for ordered persistence and UI/watchdog progress.
  const cpuCap = Math.min(
    Math.max(0, Math.floor(options.availableParallelism) - 1),
    MAX_AUTOMATIC_WORKERS
  );

  // A worker holds query caches in addition to SQLite pages. Reserve 30% of
  // currently available memory for the writer and non-resolution state.
  const perWorker = Math.min(
    Math.max(options.databaseSizeBytes * 0.2, 256 * 1024 * 1024),
    1.5 * 1024 * 1024 * 1024
  );
  const memoryCap = Math.floor((options.availableMemoryBytes * 0.7) / perWorker);
  // On 8+ GiB Chromium-class databases without generous RAM headroom (< 2.5× DB),
  // cap automatic workers at 4 so workers do not evict the DB from OS page cache.
  const pageCacheCap =
    options.databaseSizeBytes >= 8 * 1024 ** 3 &&
    options.availableMemoryBytes < options.databaseSizeBytes * 2.5
      ? 4
      : MAX_AUTOMATIC_WORKERS;
  const size = Math.min(cpuCap, memoryCap, pageCacheCap);
  return size >= 2 ? size : null;
}

export class ResolverPool {
  private readonly workers: PoolWorker[] = [];
  /** File-affinity map: keep a file's chunks on the worker that already cached its reads (#3183). */
  private readonly fileWorkers = new Map<string | undefined, PoolWorker>();
  private readonly taskQueue: QueuedTask[] = [];
  private readonly waiters = new Map<number, Waiter>();
  private readonly synthWaiters = new Map<number, SynthWaiter>();
  private readonly recycleWaiters = new Map<number, () => void>();
  private nextId = 1;
  private failed: Error | null = null;
  private destroying = false;

  get size(): number {
    return this.workers.length;
  }

  get isHealthy(): boolean {
    return !this.failed && !this.destroying && this.workers.length > 0;
  }

  static worthParallel(batchLength: number): boolean {
    return batchLength >= MIN_PARALLEL_BATCH;
  }

  /**
   * Create a pool only when the compiled worker exists and node:sqlite is in
   * use. Returning null is an intentional sequential fallback.
   */
  static tryCreate(
    dbPath: string,
    projectRoot: string,
    options?: { beforeStart?: () => void; maxWorkers?: number }
  ): ResolverPool | null {
    if (process.env.CODEGRAPH_NO_PARALLEL_RESOLVE === '1') return null;
    if (process.env.CODEGRAPH_FORCE_WASM === '1') return null;

    const workerScript = path.join(__dirname, 'resolver-worker.js');
    if (!fs.existsSync(workerScript)) return null;

    let databaseSizeBytes = 0;
    try {
      databaseSizeBytes = fs.statSync(dbPath).size;
    } catch {
      // The 256 MB per-worker floor remains in effect.
    }

    const availableMemoryBytes = memoryBudgetBytes();
    const availableParallelism = os.availableParallelism();
    const rawSize = resolveResolverPoolSize({
      explicit: process.env.CODEGRAPH_RESOLVE_WORKERS,
      availableParallelism,
      availableMemoryBytes,
      databaseSizeBytes,
    });
    const size =
      rawSize !== null && options?.maxWorkers !== undefined
        ? Math.min(rawSize, Math.max(2, options.maxWorkers))
        : rawSize;
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
      console.error(
        `[resolve-pool] ${size === null ? 'disabled' : `workers=${size}`} ` +
          `(cpus=${availableParallelism}, freeMB=${Math.round(availableMemoryBytes / 1024 / 1024)}, ` +
          `dbMB=${Math.round(databaseSizeBytes / 1024 / 1024)})`
      );
    }
    if (size === null) return null;

    options?.beforeStart?.();

    try {
      return new ResolverPool(workerScript, dbPath, projectRoot, size);
    } catch {
      return null;
    }
  }

  private constructor(
    workerScript: string,
    dbPath: string,
    projectRoot: string,
    size: number
  ) {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(workerScript, {
        env: languageScopeWorkerEnv(),
        // Limit V8's young generation, not total worker RSS or SQLite caches.
        resourceLimits: { maxYoungGenerationSizeMb: 48 },
      });
      let readyResolve!: () => void;
      let readyReject!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
      });
      // A rejected readiness promise may race with pool downgrade before the
      // caller attaches Promise.all. Attach a no-op observer immediately.
      void ready.catch(() => undefined);

      const member: PoolWorker = { worker, ready, busy: 0 };
      worker.on('message', (raw: unknown) => {
        const message = (raw ?? {}) as {
          type?: string;
          id?: number;
          error?: string;
          result?: ResolverAdmissionResult;
          edges?: Edge[];
          ms?: number;
        };
        if (message.type === 'ready') {
          readyResolve();
          return;
        }
        if (message.type === 'result' && message.id !== undefined && message.result) {
          member.busy = Math.max(0, member.busy - 1);
          const waiter = this.waiters.get(message.id);
          if (waiter) {
            this.waiters.delete(message.id);
            clearTimeout(waiter.timer);
            waiter.resolve(message.result);
          }
          this.pump();
          return;
        }
        if (message.type === 'synth-result' && message.id !== undefined && Array.isArray(message.edges)) {
          member.busy = Math.max(0, member.busy - 1);
          const waiter = this.synthWaiters.get(message.id);
          if (waiter) {
            this.synthWaiters.delete(message.id);
            clearTimeout(waiter.timer);
            waiter.resolve({ edges: message.edges, ms: message.ms ?? 0 });
          }
          return;
        }
        if (message.type === 'synth-error' && message.id !== undefined) {
          member.busy = Math.max(0, member.busy - 1);
          const waiter = this.synthWaiters.get(message.id);
          if (waiter) {
            this.synthWaiters.delete(message.id);
            clearTimeout(waiter.timer);
            waiter.reject(new Error(message.error || 'resolver worker synthesis failed'));
          }
          return;
        }
        if (message.type === 'recycled' && message.id !== undefined) {
          const done = this.recycleWaiters.get(message.id);
          if (!done) return;
          this.recycleWaiters.delete(message.id);
          done();
          return;
        }
        if (message.type === 'error') {
          const error = new Error(message.error || 'resolver worker failed');
          readyReject(error);
          this.fail(error);
        }
      });
      worker.on('error', (error) => {
        if (member.retired) return;
        readyReject(error);
        this.fail(error);
      });
      worker.on('exit', (code) => {
        if (!this.destroying && !member.retired && code !== 0) {
          const error = new Error(`resolver worker exited with code ${code}`);
          readyReject(error);
          this.fail(error);
        }
      });
      worker.postMessage({ type: 'open', dbPath, projectRoot });
      this.workers.push(member);
    }
  }

  async ready(): Promise<void> {
    await Promise.all(this.workers.map((member) => member.ready));
  }

  /**
   * Dispatch at most one in-flight chunk per idle worker from `taskQueue`,
   * preferring a queued chunk whose leading file already has warm caches on
   * that worker. Starting each chunk's timeout only upon actual dispatch avoids
   * false queue-wait timeouts during cold worker warmup and dynamically balances
   * slow C++ chunks across all workers.
   */
  private pump(): void {
    if (this.failed || this.taskQueue.length === 0) return;
    for (const member of this.workers) {
      if (member.busy > 0 || this.taskQueue.length === 0 || this.failed) continue;
      let pick = this.taskQueue.findIndex(
        (task) => this.fileWorkers.get(task.chunk[0]?.filePath) === member
      );
      if (pick < 0) pick = 0;
      const task = this.taskQueue.splice(pick, 1)[0]!;
      const id = this.nextId++;
      if (this.fileWorkers.size > 4096) this.fileWorkers.clear();
      this.fileWorkers.set(task.chunk[task.chunk.length - 1]?.filePath, member);
      member.busy++;

      const timer = setTimeout(() => {
        if (!this.waiters.delete(id)) return;
        const error = new Error(`resolver worker task timed out after ${resolverTaskTimeoutMs()}ms`);
        this.fail(error);
        task.reject(error);
      }, resolverTaskTimeoutMs());
      timer.unref?.();

      this.waiters.set(id, { resolve: task.resolve, reject: task.reject, timer });
      member.worker.postMessage({ type: 'resolve', id, refs: task.chunk });
    }
  }

  /**
   * Resolve one database batch without side effects.
   *
   * Promise.all preserves the order of the chunk promise array, independent of
   * worker completion order.
   */
  async resolveBatch(refs: UnresolvedReference[]): Promise<ResolverAdmissionResult> {
    if (this.failed) throw this.failed;

    const chunks: Promise<ResolverAdmissionResult>[] = [];
    for (let offset = 0; offset < refs.length; offset += RESOLUTION_CHUNK_SIZE) {
      const chunk = refs.slice(offset, offset + RESOLUTION_CHUNK_SIZE);
      chunks.push(new Promise<ResolverAdmissionResult>((resolve, reject) => {
        this.taskQueue.push({ chunk, resolve, reject });
      }));
    }
    this.pump();

    const settled = await Promise.all(chunks);
    const combined: ResolverAdmissionResult = {
      resolved: [],
      unresolved: [],
      discardedRowIds: [],
      discardedLegacy: [],
      deferredChain: [],
      byMethod: {},
    };
    for (const result of settled) {
      combined.resolved.push(...result.resolved);
      combined.unresolved.push(...result.unresolved);
      if (result.discardedRowIds?.length) {
        combined.discardedRowIds.push(...result.discardedRowIds);
      }
      if (result.discardedLegacy?.length) {
        combined.discardedLegacy!.push(...result.discardedLegacy);
      }
      combined.deferredChain.push(...result.deferredChain);
      if (result.profile) {
        combined.profile ??= newProfile();
        mergeProfile(combined.profile, result.profile);
      }
      for (const [method, count] of Object.entries(result.byMethod)) {
        combined.byMethod[method] = (combined.byMethod[method] || 0) + count;
      }
    }
    return combined;
  }

  /**
   * Close and reopen every worker's read-only SQLite connection at a pool-idle
   * boundary so WAL checkpoints advance without losing worker in-memory caches
   * (or release all caches when transitioning to synthesis).
   */
  async recycleWorkers(options: { clearCaches?: boolean } = {}): Promise<void> {
    if (this.failed) throw this.failed;
    await Promise.all(
      this.workers.map(
        (member) =>
          new Promise<void>((resolve, reject) => {
            const id = this.nextId++;
            const timer = setTimeout(() => {
              if (this.recycleWaiters.delete(id)) {
                const err = new Error('resolver worker recycle timed out');
                this.fail(err);
                reject(err);
              }
            }, 10_000);
            timer.unref?.();
            this.recycleWaiters.set(id, () => {
              clearTimeout(timer);
              resolve();
            });
            member.worker.postMessage({
              type: 'recycle',
              id,
              clearCaches: options.clearCaches,
            });
          })
      )
    );
  }

  /**
   * Terminate excess workers at an idle phase boundary (e.g. between batched
   * resolution and parallel synthesis) to reclaim V8/SQLite memory immediately.
   */
  async trimWorkers(maxCount: number): Promise<void> {
    if (this.failed || this.workers.length <= maxCount) return;
    const excess = this.workers.splice(Math.max(1, maxCount));
    this.fileWorkers.clear();
    await Promise.all(
      excess.map(async (member) => {
        member.retired = true;
        try {
          await member.worker.terminate();
        } catch {
          // Already exited.
        }
      })
    );
  }

  /**
   * Run one named read-only synthesis pass on the least-busy worker.
   * Rejects on pass/worker error so the caller can seamlessly retry on the main thread.
   */
  async runSynthPass(passName: string): Promise<SynthPassResult> {
    if (this.failed) throw this.failed;
    if (this.workers.length === 0) throw new Error('resolver pool has no active workers');
    const member = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    const id = this.nextId++;
    member.busy++;
    const configuredSynth = Number.parseInt(process.env.CODEGRAPH_SYNTH_TIMEOUT_MS ?? '', 10);
    const defaultSynthTimeout = Math.max(resolverTaskTimeoutMs(), 600_000);
    const timeoutMs =
      Number.isFinite(configuredSynth) && configuredSynth > 0
        ? configuredSynth
        : defaultSynthTimeout;
    return new Promise<SynthPassResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.synthWaiters.delete(id)) return;
        member.busy = Math.max(0, member.busy - 1);
        // Immediately terminate the timed-out worker so it cannot keep running
        // in the background competing with the main-thread retry for CPU/RAM/I/O.
        member.retired = true;
        void member.worker.terminate().catch(() => undefined);
        const error = new Error(`resolver worker synth '${passName}' timed out after ${timeoutMs}ms`);
        this.fail(error);
        reject(error);
      }, timeoutMs);
      timer.unref?.();
      this.synthWaiters.set(id, { member, resolve, reject, timer });
      member.worker.postMessage({ type: 'synth', id, pass: passName });
    });
  }

  private fail(error: Error): void {
    if (!this.failed) this.failed = error;
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(this.failed);
    }
    this.waiters.clear();
    for (const waiter of this.synthWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.member.busy = Math.max(0, waiter.member.busy - 1);
      waiter.reject(this.failed);
    }
    this.synthWaiters.clear();
    for (const task of this.taskQueue.splice(0)) {
      task.reject(this.failed);
    }
    for (const done of this.recycleWaiters.values()) done();
    this.recycleWaiters.clear();
  }

  async destroy(): Promise<void> {
    this.destroying = true;
    if (!this.failed) this.fail(new Error('resolver pool destroyed'));
    await Promise.all(
      this.workers.map(async ({ worker }) => {
        try {
          await worker.terminate();
        } catch {
          // Already exited.
        }
      })
    );
  }
}

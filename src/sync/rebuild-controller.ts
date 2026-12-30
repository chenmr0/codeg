import * as fs from 'fs';
import * as path from 'path';
import { fork, type ForkOptions, type StdioOptions } from 'child_process';
import type { IndexProgress, IndexResult } from '../extraction';
import type { SqliteDatabase } from '../db';
import { CATCHUP, metadata } from './portable/metadata';
import { hasStockSchema, isSourceOwned } from './source-ownership';

/** Both builders can run under a detached Windows daemon. Node forwards
 * windowsHide to spawn, but the Node 20 ForkOptions type omits it. */
export function forkRebuildWorker(worker: string, args: string[], stdio: StdioOptions) {
  const options: ForkOptions & { windowsHide: boolean } = {
    windowsHide: true,
    stdio,
    // Never inherit test loaders, debugger ports or eval source.
    execArgv: process.execArgv.filter(arg => arg === '--liftoff-only' || /^--max[-_]old[-_]space[-_]size=\d+$/.test(arg)),
    env: { ...process.env, CODEGRAPH_ADAPTIVE_CHILD: '1' },
  };
  return fork(worker, args, options);
}

/** Reject on cancellation only after the child exited, so callers may then release the root lock. */
export async function runRebuildChild(root: string, databasePath: string, options: {
  signal?: AbortSignal; onProgress?: (progress: IndexProgress) => void;
}): Promise<IndexResult> {
  if (options.signal?.aborted) throw new Error('Adaptive rebuild cancelled');
  const worker = path.join(__dirname, 'rebuild-worker.js');
  if (!fs.existsSync(worker)) throw new Error('Adaptive rebuild worker is not built');
  const out = fs.openSync(path.join(path.dirname(databasePath), 'build.stdout.log'), 'wx');
  let err: number | undefined;
  try {
    err = fs.openSync(path.join(path.dirname(databasePath), 'build.stderr.log'), 'wx');
    return await new Promise<IndexResult>((resolve, reject) => {
      // Inheriting a file descriptor prevents libuv from using CREATE_NO_WINDOW.
      const pipeLogs = process.platform === 'win32';
      const child = forkRebuildWorker(worker, [root, databasePath],
        pipeLogs ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', out, err!, 'ipc']);
      let result: IndexResult | undefined;
      let failure: Error | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let cancelled = false;
      const abort = (): void => {
        cancelled = true;
        child.kill('SIGTERM');
        killTimer ??= setTimeout(() => child.kill('SIGKILL'), 2000);
        killTimer.unref();
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (pipeLogs) {
        // The child's close event follows pipe closure. Finish each write
        // before returning so the finally block cannot close a pending log.
        const forward = (fd: number) => (chunk: Buffer) => {
          if (failure) return;
          try { fs.writeFileSync(fd, chunk); }
          catch (error) { failure = error as Error; abort(); }
        };
        child.stdout!.on('data', forward(out));
        child.stderr!.on('data', forward(err!));
      }
      child.on('message', (message: unknown) => {
        const m = message as { type?: string; result?: IndexResult; progress?: IndexProgress };
        if (m?.type === 'result') result = m.result;
        if (m?.type === 'progress' && m.progress) {
          try { options.onProgress?.(m.progress); }
          catch (error) { failure = error instanceof Error ? error : new Error(String(error)); abort(); }
        }
      });
      child.on('error', error => { failure = error; });
      child.once('close', (code, signal) => {
        options.signal?.removeEventListener('abort', abort);
        if (killTimer) clearTimeout(killTimer);
        if (cancelled || failure || code !== 0 || !result) {
          reject(failure ?? new Error(cancelled ? 'Adaptive rebuild cancelled; old generation retained' :
            `Adaptive rebuild child failed (code=${code}, signal=${signal}); old generation retained`));
        } else resolve(result);
      });
      if (options.signal?.aborted) abort();
    });
  } finally { fs.closeSync(out); if (err !== undefined) fs.closeSync(err); }
}

const ALLOWED_REBUILD_WARNING_CODES = new Set([
  'skipped_macro_data_header',
  'skipped_gperf_table',
]);

/** Validate the private index itself. Its recorded files are the baseline for source catch-up. */
export function validateRebuiltDatabase(db: SqliteDatabase, candidateId: string, portable = false): boolean {
  if (!(portable ? hasStockSchema(db) : isSourceOwned(db))) return false;
  if (metadata(db, CATCHUP) !== candidateId || metadata(db, 'index_completeness') !== 'complete') return false;
  const quick = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
  if (quick.length !== 1 || Object.values(quick[0]!)[0] !== 'ok') return false;
  if (db.prepare('PRAGMA foreign_key_check').get()) return false;
  for (const file of db.prepare('SELECT path, content_hash AS hash, errors FROM files').iterate()) {
    if (typeof file.path !== 'string' || path.isAbsolute(file.path) || file.path.includes('\\') ||
        file.path.includes('\0') || file.path.split('/').some((part: string) => !part || part === '.' || part === '..') ||
        typeof file.hash !== 'string' || !/^[0-9a-f]{64}$/.test(file.hash)) return false;
    if (file.errors) {
      let diagnostics: unknown;
      try { diagnostics = JSON.parse(file.errors); } catch { return false; }
      if (!Array.isArray(diagnostics) || diagnostics.some(diagnostic => !diagnostic ||
        !ALLOWED_REBUILD_WARNING_CODES.has(diagnostic.code) || diagnostic.severity !== 'warning')) return false;
    }
  }
  const objects = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger','table')").all() as Array<{name:string}>).map(row => row.name));
  return ['nodes_fts', 'nodes_ai', 'nodes_ad', 'nodes_au', 'idx_edges_identity', 'idx_nodes_name', 'idx_nodes_kind', 'idx_unresolved_status'].every(name => objects.has(name));
}

/** Wait for worker exit on every path: validation cannot outlive writer ownership. */
export async function runAdaptiveReadWorker<T>(job: import('./rebuild-validation-worker').AdaptiveReadJob,
  options: { signal?: AbortSignal } = {}): Promise<T> {
  if (options.signal?.aborted) throw new Error('Adaptive read cancelled');
  // TypeScript development/tests still execute the explicitly built worker.
  // Packaged JS always resolves its adjacent, version-matched worker.
  const workerPath = __filename.endsWith('.ts')
    ? path.resolve(__dirname, '../../dist/sync/rebuild-validation-worker.js')
    : path.join(__dirname, 'rebuild-validation-worker.js');
  if (!fs.existsSync(workerPath)) throw new Error('Adaptive validation worker is not built');
  const { Worker } = await import('worker_threads');
  const worker = new Worker(workerPath, { workerData: { job, parentExecArgv: [...process.execArgv] } });
  return await waitForAdaptiveReadWorker<T>(worker, options.signal);
}

/** @internal Lifecycle seam tested without starting expensive graph validation. */
export function waitForAdaptiveReadWorker<T>(worker: import('worker_threads').Worker, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let result: T | undefined;
    let received = false;
    let failure: Error | undefined;
    let cancelled = false;
    const abort = (): void => { cancelled = true; void worker.terminate().catch(error => { failure = error; }); };
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('message', (message: { result?: T; error?: string }) => {
      if (!message || typeof message !== 'object') failure = new Error('Malformed adaptive worker response');
      else if (message.error) failure = new Error(message.error);
      else if (Object.prototype.hasOwnProperty.call(message, 'result')) { result = message.result; received = true; }
      else failure = new Error('Adaptive worker response has no result');
    });
    worker.on('error', error => { failure = error; });
    worker.once('exit', code => {
      signal?.removeEventListener('abort', abort);
      if (cancelled || failure || code !== 0 || !received) reject(failure ?? new Error(cancelled ?
        'Adaptive read cancelled; old generation retained' : `Adaptive validation worker exited ${code}`));
      else resolve(result as T);
    });
    if (signal?.aborted) abort();
  });
}

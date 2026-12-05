import { describe, expect, it } from 'vitest';
import {
  MAX_PARSE_TIMER_MS,
  ParseWorkerPool,
  computeParseTimeoutBudget,
  resolveParsePoolSize,
  resolveParseTimeoutMs,
  type ParsePoolWorker,
  type ParseTask,
} from '../src/extraction/parse-pool';
import type { ExtractionResult, Language } from '../src/types';

type MessageListener = (message: unknown) => void;

class FakeWorker implements ParsePoolWorker {
  private messageListener?: MessageListener;
  private exitListener?: (code: number) => void;
  readonly loadMessages: unknown[] = [];
  readonly parseMessages: unknown[] = [];
  active = true;

  constructor(
    private readonly parse: (
      message: { id: number; filePath: string }
    ) => Promise<ExtractionResult> | ExtractionResult
  ) {}

  on(
    event: 'message' | 'error' | 'exit',
    listener: MessageListener | ((error: Error) => void) | ((code: number) => void)
  ): void {
    if (event === 'message') this.messageListener = listener as MessageListener;
    if (event === 'exit') this.exitListener = listener as (code: number) => void;
  }

  postMessage(raw: unknown): void {
    const message = raw as {
      type: string;
      id?: number;
      filePath?: string;
    };
    if (message.type === 'load-grammars') {
      this.loadMessages.push(raw);
      setImmediate(() => {
        if (this.active) {
          this.messageListener?.({ type: 'grammars-loaded' });
        }
      });
      return;
    }
    if (
      message.type === 'parse' &&
      message.id !== undefined &&
      message.filePath
    ) {
      this.parseMessages.push(raw);
      void Promise.resolve(
        this.parse({ id: message.id, filePath: message.filePath })
      ).then((result) => {
        if (this.active) {
          this.messageListener?.({
            type: 'parse-result',
            id: message.id,
            result,
          });
        }
      });
    }
  }

  terminate(): Promise<number> {
    this.active = false;
    return Promise.resolve(0);
  }
}

const task = (filePath: string): ParseTask => ({
  filePath,
  content: 'export function value() {}',
  language: 'typescript' as Language,
});

const result = (tag: number): ExtractionResult => ({
  nodes: [],
  edges: [],
  unresolvedReferences: [],
  errors: [],
  durationMs: tag,
});

describe('parse pool sizing', () => {
  it('keeps a rollback path and caps automatic parallelism', () => {
    expect(resolveParsePoolSize('1', 32)).toBe(1);
    expect(resolveParsePoolSize('4', 32)).toBe(4);
    expect(resolveParsePoolSize(undefined, 32)).toBe(8);
    expect(resolveParsePoolSize(undefined, 2)).toBe(1);
  });
});

describe('ParseWorkerPool', () => {
  it('dispatches parsing concurrently', async () => {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pool = new ParseWorkerPool({
      languages: ['typescript'],
      size: 4,
      createWorker: () =>
        new FakeWorker(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await gate;
          active--;
          return result(1);
        }),
    });
    pool.prewarm();

    const pending = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((file) =>
      pool.requestParse(task(file))
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(maxActive).toBe(4);
    release();
    await Promise.all(pending);
    await pool.destroy();
  });

  it('initializes every worker with the fork C/C++ macro context', async () => {
    const workers: FakeWorker[] = [];
    const pool = new ParseWorkerPool({
      languages: ['c', 'cpp'],
      size: 3,
      macroNames: ['DECLARE_FN', 'API_EXPORT'],
      bodylessMacroNames: ['EMPTY_GUARD'],
      createWorker: () => {
        const worker = new FakeWorker(() => result(1));
        workers.push(worker);
        return worker;
      },
    });
    pool.prewarm();
    await pool.waitUntilReady();

    expect(workers).toHaveLength(3);
    for (const worker of workers) {
      const load = worker.loadMessages[0] as {
        macroNames: string[];
        bodylessMacroNames: string[];
      };
      expect(load.macroNames).toEqual(['DECLARE_FN', 'API_EXPORT']);
      expect(load.bodylessMacroNames).toEqual(['EMPTY_GUARD']);
    }
    await pool.destroy();
  });

  it('returns results through a size-one rollback pool', async () => {
    const pool = new ParseWorkerPool({
      languages: ['typescript'],
      size: 1,
      createWorker: () => new FakeWorker(() => result(42)),
    });
    const parsed = await pool.requestParse(task('one.ts'));
    expect(parsed.durationMs).toBe(42);
    await pool.destroy();
  });

  it('forwards declaration-macro recovery fallback mode to the worker', async () => {
    const workers: FakeWorker[] = [];
    const pool = new ParseWorkerPool({
      languages: ['cpp'],
      size: 1,
      createWorker: () => {
        const worker = new FakeWorker(() => result(7));
        workers.push(worker);
        return worker;
      },
    });
    await pool.requestParse({
      filePath: 'retry.cpp',
      content: 'int value;',
      language: 'cpp',
      skipDeclarationMacroRecovery: true,
    });

    expect(workers[0]!.parseMessages[0]).toEqual(expect.objectContaining({
      skipDeclarationMacroRecovery: true,
    }));
    await pool.destroy();
  });

  it('bounds parse timeout and hard-kill grace for large files while keeping default 30s for small files', () => {
    expect(computeParseTimeoutBudget(10_000, 10_000)).toEqual({
      timeoutMs: 10_000,
      graceMs: 20_000,
      hardKillMs: 30_000,
    });
    expect(computeParseTimeoutBudget(10_000, 3_600_000)).toEqual({
      timeoutMs: 60_000,
      graceMs: 30_000,
      hardKillMs: 90_000,
    });
    expect(computeParseTimeoutBudget(120_000, 3_600_000)).toEqual({
      timeoutMs: 120_000,
      graceMs: 30_000,
      hardKillMs: 150_000,
    });
    expect(computeParseTimeoutBudget(50, 100)).toEqual({
      timeoutMs: 50,
      graceMs: 100,
      hardKillMs: 150,
    });
    expect(resolveParseTimeoutMs('2147483648')).toBe(MAX_PARSE_TIMER_MS);
    expect(resolveParseTimeoutMs(String(Number.MAX_SAFE_INTEGER))).toBe(MAX_PARSE_TIMER_MS);
    expect(computeParseTimeoutBudget(2_147_483_648, 100)).toEqual({
      timeoutMs: MAX_PARSE_TIMER_MS,
      graceMs: 30_000,
      hardKillMs: MAX_PARSE_TIMER_MS + 30_000,
    });
  });

  it('clamps oversized parseTimeoutMs so Node timers never overflow to 1ms', async () => {
    const pool = new ParseWorkerPool({
      languages: ['typescript'],
      size: 1,
      parseTimeoutMs: 2_147_483_648,
      createWorker: () =>
        new FakeWorker(async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return result(77);
        }),
    });

    const parsed = await pool.requestParse(task('slow-but-ok.ts'));
    expect(parsed.durationMs).toBe(77);
    await pool.destroy();
  });

  it('terminates a hung worker on hard timeout and recovers with a fresh worker', async () => {
    let workerIndex = 0;
    const workers: FakeWorker[] = [];
    const pool = new ParseWorkerPool({
      languages: ['typescript'],
      size: 1,
      parseTimeoutMs: 25,
      createWorker: () => {
        const idx = workerIndex++;
        const worker = new FakeWorker((msg) => {
          if (idx === 0 && msg.filePath === 'hung.ts') {
            return new Promise<ExtractionResult>(() => {});
          }
          return result(99);
        });
        workers.push(worker);
        return worker;
      },
    });

    await expect(pool.requestParse(task('hung.ts'))).rejects.toThrow(
      'Parse timed out after 75ms'
    );
    expect(workers[0]!.active).toBe(false);

    const recovered = await pool.requestParse(task('healthy.ts'));
    expect(recovered.durationMs).toBe(99);
    await pool.destroy();
  });
});

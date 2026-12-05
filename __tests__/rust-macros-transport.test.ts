import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MAX_RUST_MACRO_BATCH_BYTES,
  MAX_RUST_MACRO_BATCH_FILES,
  splitRustMacroBatches,
  streamRustMacros,
} from '../src/extraction/rust-macros';
import { buildMacroContext } from '../src/extraction/macro-scan';
vi.mock('child_process', () => ({ spawn: vi.fn() }));

describe('bounded macro transport failure recovery', () => {
  let root: string;
  let output: PassThrough;
  let close: (code: number) => void;
  let respond: () => void;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-macro-pipe-'));
    vi.stubEnv('CODEGRAPH_RUST_MACROS', '1'); vi.stubEnv('CODEGRAPH_RUST_MACROS_PATH', process.execPath);
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter();
      const input = new PassThrough(); output = new PassThrough();
      let closed = false;
      close = code => { if (closed) return; closed = true; output.end(); queueMicrotask(() => child.emit('close', code)); };
      input.on('finish', () => queueMicrotask(() => respond()));
      return Object.assign(child, { stdin: input, stdout: output, stderr: new PassThrough(),
        kill: () => { close(1); return true; } }) as ReturnType<typeof spawn>;
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  const row = { protocol: 1, path: 'a.h', status: 'ok', reason: 'none', bytes: 10, readMs: 0, scanMs: 0,
    contribution: { names: ['A'], bodyless: [], definitions: [{ name: 'A', parameters: null, replacement: '中文😀' }] } };
  const collect = async () => { const rows = []; for await (const r of streamRustMacros(root, ['a.h'])) rows.push(r); return rows; };
  it('handles records split inside UTF-8 characters', async () => {
    respond = () => { for (const byte of Buffer.from(JSON.stringify(row) + '\n')) output.write(Buffer.from([byte])); close(0); };
    expect(await collect()).toEqual([row]);
  });
  it.each(['partial', 'missing', 'extra', 'bad-json', 'wrong-order', 'exit-error'])('rejects %s streams', async mode => {
    respond = () => {
      if (mode === 'partial') output.write(JSON.stringify(row));
      else if (mode === 'extra') output.write(JSON.stringify(row) + '\n' + JSON.stringify(row) + '\n');
      else if (mode === 'bad-json') output.write('not-json\n');
      else if (mode === 'wrong-order') output.write(JSON.stringify({ ...row, path: 'b.h' }) + '\n');
      else if (mode === 'exit-error') output.write(JSON.stringify(row) + '\n');
      close(mode === 'exit-error' ? 1 : 0);
    };
    await expect(collect()).rejects.toThrow();
  });
  it('rejects a hung helper on a bounded timer', async () => {
    vi.stubEnv('CODEGRAPH_RUST_MACROS_TIMEOUT_MS', '100'); respond = () => {};
    await expect(collect()).rejects.toThrow('timeout');
  });
  it('rejects invalid UTF-8 rather than indexing replacement characters', async () => {
    respond = () => {
      output.write(Buffer.concat([Buffer.from(JSON.stringify(row).replace('中文😀', 'PLACEHOLDER').split('PLACEHOLDER')[0]!),
        Buffer.from([255]), Buffer.from(JSON.stringify(row).replace('中文😀', 'PLACEHOLDER').split('PLACEHOLDER')[1]! + '\n')]));
      close(0);
    };
    await expect(collect()).rejects.toThrow('response-encoding');
  });
  it('discards already delivered native data before rebuilding a failed context', async () => {
    fs.writeFileSync(path.join(root, 'a.h'), '#define REAL 1\n');
    respond = () => { output.write(JSON.stringify(row) + '\n'); setTimeout(() => close(1), 5); };
    const context = await buildMacroContext(root, ['a.h']);
    expect(context.metrics.mode).toBe('fallback'); expect([...context.names]).toEqual(['REAL']);
    expect(context.definitions.map(d => d.name)).toEqual(['REAL']);
  });

  it('splits large path lists into bounded helper batches without hitting request-limit', () => {
    const small = ['a.h', 'b.h', 'c.h'];
    expect(splitRustMacroBatches(root, small, 4)).toEqual([small]);

    // Exceeds byte budget (simulate 150k long Chromium-like paths -> >9 MiB JSON)
    const many = Array.from(
      { length: 150_000 },
      (_, i) => `third_party/blink/renderer/modules/feature_${i}/long_header_name_${i}.h`,
    );
    const batches = splitRustMacroBatches(root, many, 4);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(many);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(MAX_RUST_MACRO_BATCH_FILES);
      const payload = JSON.stringify({ protocol: 1, root: path.resolve(root), paths: batch, workers: 4 });
      expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(MAX_RUST_MACRO_BATCH_BYTES);
    }
  });

  it('streams rows in exact order across multiple helper batches', async () => {
    const files = Array.from({ length: MAX_RUST_MACRO_BATCH_FILES + 2 }, (_, i) => `f${i}.h`);
    const spawnedBatches: string[][] = [];
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter();
      const input = new PassThrough();
      const out = new PassThrough();
      const chunks: Buffer[] = [];
      let closed = false;
      const done = (code: number) => {
        if (closed) return;
        closed = true;
        out.end();
        queueMicrotask(() => child.emit('close', code));
      };
      input.on('data', (chunk: Buffer) => chunks.push(chunk));
      input.on('finish', () => {
        const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { paths: string[] };
        spawnedBatches.push(req.paths);
        for (const p of req.paths) {
          out.write(JSON.stringify({
            protocol: 1, path: p, status: 'ok', reason: 'none', bytes: 1, readMs: 0, scanMs: 0,
            contribution: { names: [], bodyless: [], definitions: [] },
          }) + '\n');
        }
        done(0);
      });
      return Object.assign(child, {
        stdin: input, stdout: out, stderr: new PassThrough(),
        kill: () => { done(1); return true; },
      }) as ReturnType<typeof spawn>;
    });

    const received: string[] = [];
    for await (const r of streamRustMacros(root, files)) received.push(r.path);
    expect(spawnedBatches).toHaveLength(2);
    expect(spawnedBatches[0]!).toHaveLength(MAX_RUST_MACRO_BATCH_FILES);
    expect(spawnedBatches[1]!).toHaveLength(2);
    expect(received).toEqual(files);
  });

  it('enforces a single shared CODEGRAPH_RUST_MACROS_TIMEOUT_MS deadline across batches', async () => {
    vi.stubEnv('CODEGRAPH_RUST_MACROS_TIMEOUT_MS', '250');
    // Trigger 2 batches via MAX_RUST_MACRO_BATCH_BYTES with few paths so mock I/O stays <5ms
    const pad = 'a'.repeat(1_000);
    const files = Array.from({ length: 4_500 }, (_, i) => `${pad}_${i}.h`);
    expect(splitRustMacroBatches(root, files, 4).length).toBeGreaterThanOrEqual(2);
    let batchIndex = 0;
    vi.mocked(spawn).mockImplementation(() => {
      const currentBatch = batchIndex++;
      const child = new EventEmitter();
      const input = new PassThrough();
      const out = new PassThrough();
      const chunks: Buffer[] = [];
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (code: number) => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        out.end();
        queueMicrotask(() => child.emit('close', code));
      };
      input.on('data', (chunk: Buffer) => chunks.push(chunk));
      input.on('finish', () => {
        const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { paths: string[] };
        // Each batch individually fits under 250ms, but together (150ms + 180ms = 330ms) they exceed the shared deadline.
        const delayMs = currentBatch === 0 ? 150 : 180;
        timer = setTimeout(() => {
          if (closed) return;
          for (const p of req.paths) {
            out.write(JSON.stringify({
              protocol: 1, path: p, status: 'ok', reason: 'none', bytes: 1, readMs: 0, scanMs: 0,
              contribution: { names: [], bodyless: [], definitions: [] },
            }) + '\n');
          }
          done(0);
        }, delayMs);
      });
      return Object.assign(child, {
        stdin: input, stdout: out, stderr: new PassThrough(),
        kill: () => { done(1); return true; },
      }) as ReturnType<typeof spawn>;
    });

    await expect((async () => {
      const rows = [];
      for await (const r of streamRustMacros(root, files)) rows.push(r);
      return rows;
    })()).rejects.toThrow('timeout');
    expect(batchIndex).toBeGreaterThanOrEqual(2);
  });
});

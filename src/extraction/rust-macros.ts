/** Validated macro scanner transport; independent of directory scan routing. */
import * as path from 'path';
import * as fs from 'fs';
import { spawn } from 'child_process';
import { TextDecoder } from 'util';
import type { MacroContribution } from './macro-scan';
import { checkRustMacroArtifact, RUST_MACRO_TARGETS } from './rust-macro-artifact';

const MAX_LINE = 32 * 1024 * 1024;
export const MAX_RUST_MACRO_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_RUST_MACRO_BATCH_BYTES = 4 * 1024 * 1024;
export const MAX_RUST_MACRO_BATCH_FILES = 50_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
export interface NativeMacroRow {
  protocol: number; path: string; status: 'ok' | 'fallback'; reason: string;
  bytes: number; readMs: number; scanMs: number; contribution?: MacroContribution;
}
export const AUTO_RUST_MACRO_FILES = 5_000;
export type RustMacroMode = 'off' | 'on' | 'verify' | 'auto';
export function rustMacroMode(fileCount = 0, platform = process.platform, arch = process.arch): RustMacroMode {
  const value = process.env.CODEGRAPH_RUST_MACROS;
  if (value === '1' || value === 'on') return 'on';
  if (value === 'verify') return 'verify';
  if (value === undefined || value === '' || value === 'auto') {
    return `${platform}-${arch}` in RUST_MACRO_TARGETS && fileCount >= AUTO_RUST_MACRO_FILES ? 'auto' : 'off';
  }
  return 'off';
}
export function rustMacroBinaryPath(): string {
  return process.env.CODEGRAPH_RUST_MACROS_PATH ?? path.join(__dirname, '..', '..', 'dist', 'native-macros',
    `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'codegraph-macros.exe' : 'codegraph-macros');
}
export function automaticRustMacroStatus(): { ready: boolean; reason: string } {
  try { checkRustMacroArtifact(rustMacroBinaryPath()); return { ready: true, reason: 'none' }; }
  catch (error) {
    const reason = error instanceof Error ? error.message : '';
    return { ready: false, reason: /^[a-z-]+$/.test(reason) ? reason : 'artifact-error' };
  }
}
export function decodeNativeMacroRow(raw: unknown, expectedPath: string): NativeMacroRow {
  const row = raw as NativeMacroRow;
  const ident = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z_]\w*$/.test(s);
  if (!row || row.protocol !== 1 || row.path !== expectedPath ||
    !['ok', 'fallback'].includes(row.status) || typeof row.reason !== 'string' || !/^[a-z][a-z0-9-]*$/.test(row.reason) ||
    !Number.isSafeInteger(row.bytes) || row.bytes < 0 ||
    ![row.readMs, row.scanMs].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) throw new Error('invalid-row');
  if (row.status === 'ok') {
    const c = row.contribution;
    if (!c || !Array.isArray(c.names) || !c.names.every(ident) || !Array.isArray(c.bodyless) ||
      !c.bodyless.every(ident) || !Array.isArray(c.definitions)) throw new Error('invalid-contribution');
    for (const d of c.definitions) {
      if (!d || !ident(d.name) || (d.parameters !== null && (!Array.isArray(d.parameters) || !d.parameters.every(ident))) ||
        (d.variadicParameter !== undefined && !ident(d.variadicParameter)) ||
        typeof d.replacement !== 'string' || d.replacement.length > 64 * 1024 || d.start !== undefined || d.end !== undefined) throw new Error('invalid-definition');
    }
  } else if (row.contribution !== undefined) throw new Error('invalid-fallback');
  return row;
}

/**
 * Split a large path list into helper-sized batches so repos with 100k+ C/C++
 * files (e.g. Chromium) do not trip the helper's 8 MiB stdin request cap and
 * fall back to JS file reads. Small/medium repos stay in a single batch.
 */
export function splitRustMacroBatches(
  root: string,
  files: string[],
  workers: number,
  maxBatchBytes = MAX_RUST_MACRO_BATCH_BYTES,
  maxBatchFiles = MAX_RUST_MACRO_BATCH_FILES,
): string[][] {
  if (files.length === 0) return [];
  const resolvedRoot = path.resolve(root);
  const headerBytes = Buffer.byteLength(
    JSON.stringify({ protocol: 1, root: resolvedRoot, paths: [], workers }),
  );
  if (headerBytes >= MAX_RUST_MACRO_REQUEST_BYTES) throw new Error('request-limit');

  const byteBudget = Math.min(maxBatchBytes, MAX_RUST_MACRO_REQUEST_BYTES);
  const fileBudget = Math.min(maxBatchFiles, 250_000);
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = headerBytes;

  for (const file of files) {
    // `+ 1` accounts for the separating comma (conservative for the first element).
    const itemBytes = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (headerBytes + itemBytes > MAX_RUST_MACRO_REQUEST_BYTES) {
      throw new Error('request-limit');
    }
    if (
      current.length > 0 &&
      (current.length >= fileBudget || currentBytes + itemBytes > byteBudget)
    ) {
      batches.push(current);
      current = [];
      currentBytes = headerBytes;
    }
    current.push(file);
    currentBytes += itemBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function* streamRustMacroBatch(
  binary: string,
  resolvedRoot: string,
  files: string[],
  workers: number,
  timeoutMs: number,
): AsyncGenerator<NativeMacroRow> {
  const request = JSON.stringify({ protocol: 1, root: resolvedRoot, paths: files, workers });
  if (Buffer.byteLength(request) > MAX_RUST_MACRO_REQUEST_BYTES || files.length > 250_000) throw new Error('request-limit');
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let failure: Error | undefined;
  const stop = (reason: string): void => { failure ??= new Error(reason); child.kill(); };
  child.on('error', () => stop('process-failed'));
  child.stdin.on('error', () => stop('input-failed'));
  child.stderr.resume(); // Never log raw source or arbitrary helper output.
  const exited = new Promise<void>(resolve => child.once('close', code => {
    if (code !== 0) failure ??= new Error('process-failed');
    resolve();
  }));
  const timer = setTimeout(() => stop('timeout'), Math.max(1, timeoutMs));
  child.stdin.end(request);
  let parts: Buffer[] = [], size = 0, index = 0;
  try {
    for await (const chunk of child.stdout) {
      const bytes = chunk as Buffer;
      let offset = 0;
      while (offset < bytes.length) {
        const newline = bytes.indexOf(10, offset);
        const piece = bytes.subarray(offset, newline < 0 ? bytes.length : newline);
        size += piece.length;
        if (size > MAX_LINE) throw new Error('response-limit');
        parts.push(piece);
        if (newline < 0) break;
        if (index >= files.length) throw new Error('response-limit');
        // Concatenate once per record, not once per pipe chunk (quadratic for
        // large generated macro tables). Decode only after UTF-8 chunks join.
        let line: string;
        try { line = utf8.decode(parts.length === 1 ? piece : Buffer.concat(parts, size)); }
        catch { throw new Error('response-encoding'); }
        parts = []; size = 0; offset = newline + 1;
        let value: unknown;
        try { value = JSON.parse(line); } catch { throw new Error('response-json'); }
        if (failure) throw failure;
        yield decodeNativeMacroRow(value, files[index++]!);
      }
    }
    await exited;
    if (failure) throw failure;
    if (size || index !== files.length) throw new Error('incomplete-stream');
  } finally {
    clearTimeout(timer);
    child.kill();
    await exited;
  }
}

/** One process per bounded batch; bounded NDJSON records and stdout backpressure. */
export async function* streamRustMacros(root: string, files: string[]): AsyncGenerator<NativeMacroRow> {
  const binary = rustMacroBinaryPath();
  if (!fs.existsSync(binary)) throw new Error('binary-missing');
  const requestedWorkers = Number(process.env.CODEGRAPH_RUST_MACROS_WORKERS);
  const workers = Number.isInteger(requestedWorkers) && requestedWorkers >= 1 && requestedWorkers <= 8 ? requestedWorkers : 4;
  const resolvedRoot = path.resolve(root);
  const batches = splitRustMacroBatches(resolvedRoot, files, workers);
  const configured = Number(process.env.CODEGRAPH_RUST_MACROS_TIMEOUT_MS);
  const totalTimeoutMs = Number.isFinite(configured) && configured >= 100 && configured <= 120_000 ? configured : 60_000;
  const deadlineMs = Date.now() + totalTimeoutMs;
  for (const batch of batches) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) throw new Error('timeout');
    yield* streamRustMacroBatch(binary, resolvedRoot, batch, workers, remainingMs);
  }
}

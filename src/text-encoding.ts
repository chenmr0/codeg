/**
 * Source File Text Encoding Detection & Decoding
 *
 * Source files on Windows and embedded/MSVC codebases are occasionally saved in
 * UTF-16 LE/BE (with or without a BOM). Reading those bytes unconditionally as
 * UTF-8 interleaves NUL (`\u0000`) code units between ASCII characters, which
 * breaks language detection (`.h` C++/ObjC heuristics), preprocessor fast paths
 * (`isPureMacroDataHeader` / `isLargeGperfGeneratedFile`), macro scanning, and
 * forces `tree-sitter-c` into catastrophic `ERROR`-recovery degradation.
 *
 * Design invariants:
 * - UTF-8 (with or without UTF-8 BOM) decodes identically to `buf.toString('utf-8')`,
 *   preserving existing hashes, offsets, and Rust/TS macro-scanner parity.
 * - Common UTF-8/ASCII files take a fast SIMD `indexOf(0)` short-circuit with
 *   negligible overhead.
 * - UTF-16 LE/BE BOMs (`FF FE` / `FE FF`) are stripped on decode (standard
 *   TextDecoder semantics) so line-1 `#define` / `^` regexes work cleanly.
 * - BOM-less UTF-16 LE/BE detection requires even length, zero `U+0000` code
 *   units in the sample, and either aligned ASCII source syntax or strong
 *   even/odd NUL parity with valid ASCII bytes — avoiding false positives on
 *   UTF-8, GBK, UTF-32, or binary buffers.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';

export type DetectedSourceEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

const SAMPLE_MAX_BYTES = 4096;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const utf16BeDecoder = new TextDecoder('utf-16be', { ignoreBOM: true });

function isAsciiTextByte(b: number): boolean {
  return b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e);
}

// A CJK code unit such as U+4E00 looks like an ASCII 'N' in the opposite
// byte order. A contiguous run of source syntax is stronger evidence than
// counting isolated zeroes. Require both a letter and a source delimiter.
function hasAsciiSyntax(sample: Buffer, highByte: 0 | 1): boolean {
  let run = 0;
  let letter = false;
  let delimiter = false;
  for (let i = 0; i < sample.length; i += 2) {
    const b = sample[i + (1 - highByte)]!;
    if (sample[i + highByte] !== 0 || !isAsciiTextByte(b)) {
      run = 0;
      letter = delimiter = false;
      continue;
    }
    run++;
    if ((b >= 65 && b <= 90) || (b >= 97 && b <= 122)) letter = true;
    else if (b <= 32 || b === 35 || b === 40 || b === 59 || b === 61) delimiter = true;
    if (run >= 6 && letter && delimiter) return true;
  }
  return false;
}

function isValidUtf8Bytes(bytes: Uint8Array): boolean {
  try {
    utf8FatalDecoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function toBuffer(bytes: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Detect whether a source buffer should be decoded as UTF-8, UTF-16 LE, or
 * UTF-16 BE. Returns the detected encoding and the byte offset past any
 * UTF-16 BOM to strip (0 for UTF-8 and BOM-less UTF-16).
 */
export function detectSourceEncoding(bytes: Buffer | Uint8Array): {
  encoding: DetectedSourceEncoding;
  bomLength: number;
} {
  const buf = toBuffer(bytes);
  const len = buf.length;
  if (len < 2) return { encoding: 'utf-8', bomLength: 0 };

  const b0 = buf[0]!;
  const b1 = buf[1]!;

  // Explicit UTF-8 BOM: keep verbatim UTF-8 decoding (including `\uFEFF`).
  if (len >= 3 && b0 === 0xef && b1 === 0xbb && buf[2] === 0xbf) {
    return { encoding: 'utf-8', bomLength: 0 };
  }

  // Explicit UTF-16 LE BOM (`FF FE`), excluding UTF-32 LE BOM (`FF FE 00 00`).
  if (b0 === 0xff && b1 === 0xfe) {
    if (len >= 4 && buf[2] === 0x00 && buf[3] === 0x00) {
      return { encoding: 'utf-8', bomLength: 0 };
    }
    return { encoding: 'utf-16le', bomLength: 2 };
  }

  // Explicit UTF-16 BE BOM (`FE FF`).
  if (b0 === 0xfe && b1 === 0xff) {
    return { encoding: 'utf-16be', bomLength: 2 };
  }

  // BOM-less UTF-16 is strictly 2-byte aligned and needs at least 2 code units.
  if (len < 4 || (len & 1) !== 0) {
    return { encoding: 'utf-8', bomLength: 0 };
  }

  const sampleEnd = Math.min(len, SAMPLE_MAX_BYTES) & ~1;
  const sample = buf.subarray(0, sampleEnd);

  // Fast path: 99.9%+ of real source files contain no NUL bytes at all.
  if (sample.indexOf(0) === -1) {
    return { encoding: 'utf-8', bomLength: 0 };
  }

  let oddZero = 0;
  let evenZero = 0;
  let leAscii = 0;
  let beAscii = 0;

  for (let i = 0; i < sampleEnd; i += 2) {
    const lo = sample[i]!;
    const hi = sample[i + 1]!;
    if (lo === 0 && hi === 0) {
      // A `U+0000` code unit does not appear in UTF-16 source text (and
      // immediately rejects UTF-32 and zero-padded binary structs).
      return { encoding: 'utf-8', bomLength: 0 };
    }
    if (hi === 0) {
      oddZero++;
      if (isAsciiTextByte(lo)) leAscii++;
    } else if (lo === 0) {
      evenZero++;
      if (isAsciiTextByte(hi)) beAscii++;
    }
  }

  const pairs = sampleEnd >>> 1;

  // Inspect a bounded tail as well when the opening comment may dominate
  // the sample. Do not join the samples into an artificial ASCII run.
  if ((evenZero && oddZero) || (len > sampleEnd && Math.max(leAscii, beAscii) < pairs * 0.15)) {
    const tail = buf.subarray(Math.max(sampleEnd, len - SAMPLE_MAX_BYTES));
    const le = hasAsciiSyntax(sample, 1) || hasAsciiSyntax(tail, 1);
    const be = hasAsciiSyntax(sample, 0) || hasAsciiSyntax(tail, 0);
    if (le && be) return { encoding: 'utf-8', bomLength: 0 };
    if (le || be) return { encoding: le ? 'utf-16le' : 'utf-16be', bomLength: 0 };
  }

  // Strong LE signal: NULs appear overwhelmingly in odd positions paired with
  // printable ASCII / whitespace. The lower-density branch handles BOM-less
  // CJK-heavy headers (e.g. long Chinese banner comments) whose UTF-16 bytes
  // are invalid UTF-8 while still carrying ASCII syntax/newlines/comment stars.
  if (
    leAscii >= 2 &&
    leAscii * 20 >= oddZero * 17 &&
    oddZero >= Math.max(2, evenZero * 4) &&
    (leAscii * 100 >= pairs * 15 || (leAscii >= 4 && !isValidUtf8Bytes(sample)))
  ) {
    return { encoding: 'utf-16le', bomLength: 0 };
  }

  if (
    beAscii >= 2 &&
    beAscii * 20 >= evenZero * 17 &&
    evenZero >= Math.max(2, oddZero * 4) &&
    (beAscii * 100 >= pairs * 15 || (beAscii >= 4 && !isValidUtf8Bytes(sample)))
  ) {
    return { encoding: 'utf-16be', bomLength: 0 };
  }

  return { encoding: 'utf-8', bomLength: 0 };
}

/**
 * Decode raw source file bytes into a JS string, transparently decoding
 * UTF-16 LE / UTF-16 BE (with or without BOM) and preserving exact UTF-8
 * behavior for everything else.
 */
export function decodeSourceBuffer(bytes: Buffer | Uint8Array): string {
  const buf = toBuffer(bytes);
  if (buf.length === 0) return '';

  const { encoding, bomLength } = detectSourceEncoding(buf);
  if (encoding === 'utf-8') {
    return buf.toString('utf-8');
  }

  const payload = bomLength > 0 ? buf.subarray(bomLength) : buf;
  if (payload.length === 0) return '';

  if (encoding === 'utf-16le') {
    return payload.toString('utf16le');
  }
  return utf16BeDecoder.decode(payload);
}

/** Synchronously read and decode a source file. */
export function readSourceFileSync(filePath: string): string {
  return decodeSourceBuffer(fs.readFileSync(filePath));
}

/** Asynchronously read and decode a source file. */
export async function readSourceFile(
  filePath: string,
  options?: { signal?: AbortSignal },
): Promise<string> {
  const bytes = options?.signal
    ? await fsp.readFile(filePath, { signal: options.signal })
    : await fsp.readFile(filePath);
  return decodeSourceBuffer(bytes);
}

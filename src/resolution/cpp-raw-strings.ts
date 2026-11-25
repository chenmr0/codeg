/**
 * C and C++ string literals and block comments as text, not code, for scans
 * that read declarations off source lines (receiver inference in name-matcher.ts).
 */
import type { ResolutionContext } from './types';

type Ranges = Array<[number, number]>;

const RAW_STRING_LINES = new WeakMap<ResolutionContext, Map<string, Map<number, Ranges>>>();

export function clearCppRawStringMemos(context: ResolutionContext): void {
  RAW_STRING_LINES.delete(context);
}

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_$]/.test(c);

/**
 * The 1-based lines of a C or C++ file that raw string literals or block
 * comments cover, each with the column ranges they occupy.
 */
export function cppNonCodeLines(file: string, context: ResolutionContext): Map<number, Ranges> {
  let memo = RAW_STRING_LINES.get(context);
  if (!memo) RAW_STRING_LINES.set(context, (memo = new Map()));
  const hit = memo.get(file);
  if (hit) return hit;
  const lines = new Map<number, Ranges>();
  const text = context.readFile(file);
  if (text && (text.includes('R"') || text.includes('/*'))) {
    let line = 1;
    let column = 0;
    const n = text.length;
    let i = 0;
    const mark = (from: number, fromLine: number, fromColumn: number, to: number): void => {
      let l = fromLine;
      let start = fromColumn;
      let c = fromColumn;
      for (let k = from; k < to; k++) {
        if (text[k] === '\n') {
          if (c > start) (lines.get(l) ?? lines.set(l, []).get(l)!).push([start, c]);
          l++;
          start = 0;
          c = 0;
        } else if (text[k] !== '\r') c++;
      }
      if (c > start) (lines.get(l) ?? lines.set(l, []).get(l)!).push([start, c]);
    };
    const advance = (to: number): void => {
      for (; i < to; i++) {
        if (text[i] === '\n') {
          line++;
          column = 0;
        } else if (text[i] !== '\r') column++;
      }
    };
    while (i < n) {
      const c = text[i]!;
      const next = text[i + 1];
      if (c === '/' && next === '/') {
        const end = text.indexOf('\n', i);
        advance(end < 0 ? n : end);
      } else if (c === '/' && next === '*') {
        const end = text.indexOf('*/', i + 2);
        const to = end < 0 ? n : end + 2;
        mark(i, line, column, to);
        advance(to);
      } else if (c === '"') {
        const prefix = /(?:u8|[uUL])?R$/.exec(text.slice(Math.max(0, i - 3), i));
        const open = prefix && !isWordChar(text[i - prefix[0].length - 1]) ? text.indexOf('(', i + 1) : -1;
        const delimiter = open > i ? text.slice(i + 1, open) : null;
        if (delimiter !== null && delimiter.length <= 16 && /^[^\s()\\]*$/.test(delimiter)) {
          const close = text.indexOf(`)${delimiter}"`, open + 1);
          const end = close < 0 ? n : close + delimiter.length + 2;
          mark(i, line, column, end);
          advance(end);
        } else {
          let k = i + 1;
          while (k < n && text[k] !== '"' && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
          advance(Math.min(n, text[k] === '"' ? k + 1 : k));
        }
      } else if (c === '\'' && !isWordChar(text[i - 1])) {
        let k = i + 1;
        while (k < n && text[k] !== '\'' && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
        advance(Math.min(n, text[k] === '\'' ? k + 1 : k));
      } else advance(i + 1);
    }
  }
  memo.set(file, lines);
  return lines;
}

/**
 * Line `line` (1-based) of a C or C++ file with raw strings, block comments,
 * line comments, and string/char literal contents blanked while keeping columns.
 */
export function cppLiteralsBlanked(text: string, line: number, rawLines: Map<number, Ranges>): string {
  const raw = rawLines.get(line);
  if (!raw && !text.includes('"') && !text.includes("'") && !text.includes('//') && !text.includes('/*')) {
    return text;
  }
  const out = text.split('');
  if (raw) {
    for (const [start, end] of raw) {
      for (let k = start; k < end && k < out.length; k++) out[k] = ' ';
    }
  }
  const inRaw = (k: number): boolean => !!raw?.some(([start, end]) => k >= start && k < end);
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (inRaw(k)) continue;
    if (c === '/' && text[k + 1] === '/') {
      for (let b = k; b < out.length; b++) out[b] = ' ';
      break;
    }
    if (c === '/' && text[k + 1] === '*') {
      const close = text.indexOf('*/', k + 2);
      const end = close < 0 ? out.length : close + 2;
      for (let b = k; b < end && b < out.length; b++) out[b] = ' ';
      k = end - 1;
      continue;
    }
    if (c !== '"' && !(c === '\'' && !isWordChar(text[k - 1]))) continue;
    let end = k + 1;
    while (end < text.length && text[end] !== c) end += text[end] === '\\' ? 2 : 1;
    for (let b = k + 1; b < Math.min(end, text.length); b++) out[b] = ' ';
    k = end;
  }
  return out.join('');
}

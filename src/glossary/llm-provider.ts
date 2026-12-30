/**
 * Pluggable LLM provider layer for offline glossary generation.
 *
 * Agent-Harness-First Design:
 *   Developers often do NOT hold standalone OpenAI/Anthropic API keys, yet
 *   already have an authenticated agent harness installed locally (`agy`,
 *   `codeagent`, `claude`, `codex`). This module invokes those harnesses in
 *   non-interactive print mode over STDIN (avoiding OS command-line length
 *   limits and shell quoting issues), while also supporting OpenAI-compatible
 *   HTTP APIs, Ollama, custom CLI commands, and offline batch JSONL workflows.
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GlossaryLLMProviderName, GlossaryProviderConfig } from './types';

export interface LLMCallResult {
  text: string;
  provider: GlossaryLLMProviderName;
  model?: string;
  durationMs: number;
}

export interface GlossaryLLMProvider {
  readonly name: GlossaryLLMProviderName;
  readonly model?: string;
  complete(prompt: string): Promise<LLMCallResult>;
}

export class LLMTimeoutError extends Error {
  readonly isTimeout = true;
  constructor(message: string) {
    super(message);
    this.name = 'LLMTimeoutError';
  }
}

interface ResolvedBinary {
  command: string;
  prefixArgs: string[];
  useShell: boolean;
  /** True on Windows when launching `.cmd`/`.bat` via `cmd.exe /d /s /c` with explicit verbatim quoting */
  isWindowsBatch?: boolean;
  resolvedPath: string;
}

export type HarnessProviderName = 'agy' | 'codeagent' | 'claude' | 'codex';

const HARNESS_BINARY_ALIASES: Record<HarnessProviderName, readonly string[]> = {
  agy: ['agy'],
  // D:\python_code\CodeAgent builds `codeagentcli` / `codeAgentCLI`; some installs alias `codeagent`
  codeagent: ['codeagentcli', 'codeAgentCLI', 'codeagent'],
  claude: ['claude'],
  codex: ['codex'],
};

/**
 * Optional/newer CLI flags that may safely be dropped when an older local
 * harness binary rejects them with an "unknown option" error.
 * Essential flags (`-p`, `--output-format`, `exec`) and explicit user overrides
 * (`--model`) are deliberately excluded so broken invocations still fail fast.
 */
const DEGRADABLE_HARNESS_FLAGS: Record<HarnessProviderName, ReadonlySet<string>> = {
  agy: new Set(['--disable-slash-commands', '--effort', '--print-timeout']),
  codeagent: new Set(['--tools', '--no-session-persistence', '--max-turns', '--effort']),
  claude: new Set(['--tools', '--no-session-persistence', '--max-turns', '--effort']),
  codex: new Set(),
};

function normalizeCliFlagName(rawFlag: string): string {
  const trimmed = rawFlag.trim().replace(/^['"`]+|['"`]+$/g, '');
  const eqIdx = trimmed.indexOf('=');
  const base = eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx);
  if (base.startsWith('--')) return base.toLowerCase();
  // Go stdlib `flag` formats missing flags with a single dash (`-effort`)
  if (base.startsWith('-') && base.length > 2) return `-${base}`.toLowerCase();
  return base.toLowerCase();
}

const SINGLE_UNKNOWN_OPTION_PATTERNS: readonly RegExp[] = [
  // Commander (`error: unknown option '--effort'`, `'--tools='`), Cobra/pflag (`unknown flag: --effort`),
  // Clap (`unexpected argument '--effort' found`), GNU getopt (`unrecognized option '--effort'`),
  // generic (`invalid option '--effort'`, `unsupported flag: --effort`)
  /\b(?:unknown|unrecognized|unsupported|invalid|unexpected)\s+(?:cli\s+)?(?:option|flag|argument|switch)\b[ \t:=]*['"`]?(--?[a-z][a-z0-9-]*)(?:=[^\s'"`]*)?['"`]?/gi,
  // Go stdlib `flag`: `flag provided but not defined: -effort`
  /\bflag\s+provided\s+but\s+not\s+defined[ \t]*:[ \t]*['"`]?(--?[a-z][a-z0-9-]*)['"`]?/gi,
  // Python click/optparse: `No such option: --effort`
  /\bno\s+such\s+(?:option|flag)[ \t]*:[ \t]*['"`]?(--?[a-z][a-z0-9-]*)['"`]?/gi,
  // yargs singular: `Unknown argument: effort`
  /\bunknown\s+argument[ \t]*:[ \t]*['"`]?([a-z][a-z0-9-]*)['"`]?/gi,
  // Inverted phrasing: `'--effort' is not a recognized option` / `'--effort' is an unknown option`
  /['"`]?(--[a-z][a-z0-9-]*)(?:=[^\s'"`]*)?['"`]?\s+is\s+(?:an?\s+(?:unknown|unrecognized|unsupported|invalid)|not\s+(?:a\s+)?(?:recognized|supported|valid))\s+(?:option|flag|argument|switch)\b/gi,
];

const MULTI_UNKNOWN_OPTION_PATTERNS: readonly RegExp[] = [
  // Python argparse (`unrecognized arguments: --no-session-persistence --effort low`),
  // yargs plural (`Unknown arguments: effort, max-turns`), generic plural (`unknown options: ...`)
  /\b(?:unknown|unrecognized|unsupported|invalid|unexpected)\s+(?:cli\s+)?(?:options|flags|arguments|switches)[ \t]*:[ \t]*([^\r\n]+)/gi,
];

/**
 * Inspect a failed harness CLI's stderr/stdout and return any degradable flags
 * that were passed in this invocation and explicitly rejected as unknown options.
 */
export function detectUnsupportedHarnessFlags(
  errorText: string,
  passedDegradableFlags: readonly string[],
): string[] {
  if (!errorText || passedDegradableFlags.length === 0) return [];
  const allowed = new Set(passedDegradableFlags.map(normalizeCliFlagName));
  const matched: string[] = [];
  const seen = new Set<string>();

  const recordIfAllowed = (rawToken: string, allowBareLongName = false) => {
    const cleaned = rawToken.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
    if (!cleaned) return;
    let normalized = normalizeCliFlagName(cleaned);
    if (allowBareLongName && !normalized.startsWith('-') && /^[a-z][a-z0-9-]*$/.test(normalized)) {
      normalized = `--${normalized}`;
    }
    if (allowed.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      matched.push(normalized);
    }
  };

  for (let i = 0; i < SINGLE_UNKNOWN_OPTION_PATTERNS.length; i++) {
    const re = new RegExp(SINGLE_UNKNOWN_OPTION_PATTERNS[i]!.source, 'gi');
    const allowBare = i === 3; // yargs `Unknown argument: effort`
    let m: RegExpExecArray | null;
    while ((m = re.exec(errorText)) !== null) {
      if (m[1]) recordIfAllowed(m[1], allowBare);
    }
  }

  for (const baseRe of MULTI_UNKNOWN_OPTION_PATTERNS) {
    const re = new RegExp(baseRe.source, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(errorText)) !== null) {
      const tail = m[1];
      if (!tail) continue;
      for (const token of tail.split(/[\s,]+/)) {
        recordIfAllowed(token, true);
      }
    }
  }

  return matched;
}

function getPassedDegradableFlags(name: HarnessProviderName, args: readonly string[]): string[] {
  const degradable = DEGRADABLE_HARNESS_FLAGS[name];
  if (degradable.size === 0) return [];
  const passed: string[] = [];
  const seen = new Set<string>();
  for (const arg of args) {
    if (!arg.startsWith('-')) continue;
    const normalized = normalizeCliFlagName(arg);
    if (degradable.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      passed.push(normalized);
    }
  }
  return passed;
}

function quoteCmdExeToken(token: string): string {
  // Always quote paths/args containing spaces or cmd metacharacters cleanly for `cmd.exe /d /s /c`.
  if (token.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(token)) return token;
  return `"${token.replace(/"/g, '""')}"`;
}

function wrapExecutablePath(filePath: string): ResolvedBinary {
  if (process.platform === 'win32') {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      return {
        command: process.env.ComSpec || 'cmd.exe',
        prefixArgs: [filePath],
        useShell: false,
        isWindowsBatch: true,
        resolvedPath: filePath,
      };
    }
    if (lower.endsWith('.ps1')) {
      return {
        command: 'powershell.exe',
        prefixArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', filePath],
        useShell: false,
        resolvedPath: filePath,
      };
    }
  }
  return { command: filePath, prefixArgs: [], useShell: false, resolvedPath: filePath };
}

const WIN_EXEC_EXTS = ['.exe', '.cmd', '.bat', '.ps1'] as const;

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function hasWinExecExt(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return WIN_EXEC_EXTS.some((ext) => lower.endsWith(ext));
}

/**
 * Locate an executable on PATH (preferring native `.exe` over `.cmd` over `.ps1`
 * on Windows so `spawn` runs cleanly without shell-escaping pitfalls).
 */
export function resolveCliBinary(nameOrPath: string): ResolvedBinary | null {
  const trimmed = nameOrPath.trim().replace(/^"+|"+$/g, '');
  if (!trimmed) return null;

  const isWin = process.platform === 'win32';

  // Explicit path (contains path separator or is absolute)
  if (trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed)) {
    const abs = path.resolve(trimmed);
    if (isWin) {
      // On Windows, npm global shims place an extensionless `#!/bin/sh` script
      // alongside `.cmd`/`.ps1` — spawning the extensionless file directly with
      // `useShell: false` fails with `spawn UNKNOWN` / `EFTYPE`.
      if (hasWinExecExt(abs)) {
        return isExistingRegularFile(abs) ? wrapExecutablePath(abs) : null;
      }
      for (const ext of WIN_EXEC_EXTS) {
        const withExt = `${abs}${ext}`;
        if (isExistingRegularFile(withExt)) {
          return wrapExecutablePath(withExt);
        }
      }
      return null;
    }
    if (isExistingRegularFile(abs)) {
      return wrapExecutablePath(abs);
    }
    return null;
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);

  if (isWin) {
    const alreadyHasExt = hasWinExecExt(trimmed);
    for (const dir of dirs) {
      if (alreadyHasExt) {
        const candidate = path.join(dir, trimmed);
        if (isExistingRegularFile(candidate)) {
          return wrapExecutablePath(candidate);
        }
      } else {
        for (const ext of WIN_EXEC_EXTS) {
          const candidate = path.join(dir, `${trimmed}${ext}`);
          if (isExistingRegularFile(candidate)) {
            return wrapExecutablePath(candidate);
          }
        }
      }
    }
    // Fallback check via `where.exe` — filter to valid Windows executable extensions
    // (skipping extensionless npm `#!/bin/sh` shims that `where.exe` lists first).
    const probe = spawnSync('where.exe', [trimmed], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (probe.status === 0 && probe.stdout.trim()) {
      const lines = probe.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => hasWinExecExt(line) && isExistingRegularFile(line));
      if (lines.length > 0) {
        lines.sort((a, b) => {
          const ia = WIN_EXEC_EXTS.findIndex((ext) => a.toLowerCase().endsWith(ext));
          const ib = WIN_EXEC_EXTS.findIndex((ext) => b.toLowerCase().endsWith(ext));
          return ia - ib;
        });
        return wrapExecutablePath(lines[0]!);
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, trimmed);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (isExistingRegularFile(candidate)) {
        return wrapExecutablePath(candidate);
      }
    } catch {
      // keep searching
    }
  }
  return null;
}

/**
 * Resolve a harness provider (`agy`, `codeagent`, `claude`, `codex`) to an executable.
 * Honors explicit `--llm-bin` / `CODEGRAPH_LLM_BIN`, otherwise probes the provider's
 * known binary aliases on PATH (e.g. `codeagentcli` -> `codeAgentCLI` -> `codeagent`).
 */
export function resolveHarnessBinary(
  name: HarnessProviderName,
  explicitBin?: string,
): ResolvedBinary | null {
  const custom = explicitBin?.trim() || process.env.CODEGRAPH_LLM_BIN?.trim();
  if (custom) {
    return resolveCliBinary(custom);
  }
  for (const alias of HARNESS_BINARY_ALIASES[name]) {
    const found = resolveCliBinary(alias);
    if (found) return found;
  }
  return null;
}

/**
 * Build non-interactive CLI flags for each supported agent harness.
 * All harnesses receive the prompt via STDIN to avoid OS command-line limits
 * and shell-quoting bugs.
 */
export function buildHarnessArgs(
  name: HarnessProviderName,
  options: {
    model?: string;
    effort?: string;
    timeoutMs?: number;
    unsupportedFlags?: ReadonlySet<string>;
  } = {},
): string[] {
  const timeoutSec = Math.max(15, Math.ceil((options.timeoutMs ?? 120_000) / 1000));
  const effort = options.effort ?? 'low';
  const skip = options.unsupportedFlags && options.unsupportedFlags.size > 0
    ? new Set([...options.unsupportedFlags].map(normalizeCliFlagName))
    : null;
  const isSkipped = (flag: string): boolean => Boolean(skip?.has(flag));

  if (name === 'agy') {
    // agy reads from STDIN cleanly when `-p` is omitted (avoiding Go flag-value parsing)
    const args: string[] = [];
    if (!isSkipped('--disable-slash-commands')) args.push('--disable-slash-commands');
    args.push('--output-format', 'text');
    if (!isSkipped('--effort')) args.push('--effort', effort);
    if (!isSkipped('--print-timeout')) args.push('--print-timeout', `${timeoutSec}s`);
    if (options.model) args.push('--model', options.model);
    return args;
  }

  if (name === 'codeagent' || name === 'claude') {
    // Verified against D:\python_code\CodeAgent (`codeagentcli` 1.2605.00) and Claude Code:
    //   - `-p` reads prompt from STDIN in print mode
    //   - `--tools=` disables all built-in tools (compatible with both .exe and Windows .cmd)
    //   - `--no-session-persistence` avoids polluting local session history
    //   - `--max-turns 1` enforces single-turn completion
    //   - Avoid `--strict-mcp-config`, which CodeAgent rejects under enterprise MCP settings
    const args = ['-p', '--output-format', 'text'];
    if (!isSkipped('--tools')) args.push('--tools=');
    if (!isSkipped('--no-session-persistence')) args.push('--no-session-persistence');
    if (!isSkipped('--max-turns')) args.push('--max-turns', '1');
    if (effort && effort !== 'none' && !isSkipped('--effort')) args.push('--effort', effort);
    if (options.model) args.push('--model', options.model);
    return args;
  }

  // codex
  const args = ['exec'];
  if (options.model) args.push('--model', options.model);
  args.push('-');
  return args;
}

/**
 * Detect available local agent harnesses / providers in priority order.
 */
export function detectAvailableProviders(): GlossaryLLMProviderName[] {
  const found: GlossaryLLMProviderName[] = [];
  for (const harness of ['agy', 'codeagent', 'claude', 'codex'] as const) {
    if (resolveHarnessBinary(harness)) found.push(harness);
  }
  if (process.env.OPENAI_API_KEY || process.env.CODEGRAPH_LLM_API_KEY) {
    found.push('openai');
  }
  return found;
}

const activeSubprocesses = new Set<ReturnType<typeof spawn>>();
let subprocessCleanupRegistered = false;

/**
 * Terminate a subprocess AND all of its descendant child processes cleanly so
 * timed-out `.cmd` / shell / agent harnesses never leave orphan processes behind.
 */
function killProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (pid) {
    if (process.platform === 'win32') {
      try {
        const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5000,
        });
        if (!res.error && res.status === 0) return;
      } catch {
        // Fall through to child.kill()
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
        return;
      } catch {
        // Fall through to child.kill()
      }
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore already-exited child
  }
}

function killAllActiveSubprocesses(): void {
  for (const child of activeSubprocesses) {
    killProcessTree(child);
  }
  activeSubprocesses.clear();
}

function ensureSubprocessCleanupRegistered(): void {
  if (subprocessCleanupRegistered) return;
  subprocessCleanupRegistered = true;
  process.on('exit', killAllActiveSubprocesses);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    const handler = () => {
      killAllActiveSubprocesses();
      // Only re-raise when we are the sole listener (avoid hijacking host signal handlers,
      // while ensuring Ctrl-C / SIGTERM still terminates the process as expected).
      if (process.listenerCount(sig) <= 1) {
        process.removeListener(sig, handler);
        if (process.platform === 'win32') {
          process.exit(sig === 'SIGINT' ? 130 : 143);
        } else {
          try {
            process.kill(process.pid, sig);
          } catch {
            process.exit(sig === 'SIGINT' ? 130 : 143);
          }
        }
      }
    };
    process.on(sig, handler);
  }
}

/**
 * Spawn a CLI subprocess, write `stdinText` to stdin, and collect stdout/stderr
 * with process-tree timeout enforcement and Windows space-safe `.cmd` handling.
 */
export function runSubprocessWithStdin(
  command: string,
  args: string[],
  stdinText: string,
  options: { timeoutMs: number; cwd?: string; useShell?: boolean; isWindowsBatch?: boolean },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  ensureSubprocessCleanupRegistered();
  return new Promise((resolve, reject) => {
    let spawnCommand = command;
    let spawnArgs = args;
    let windowsVerbatimArguments = false;

    if (options.isWindowsBatch && process.platform === 'win32' && args.length > 0) {
      // `cmd.exe /d /s /c` strips ONLY the single outermost quote pair when `/s` is set,
      // allowing paths with spaces (e.g. `C:\My Tools\agy.cmd`) AND quoted arguments to
      // coexist safely without `cmd.exe` splitting on the first space!
      const [batchPath, ...restArgs] = args;
      const innerCmd = [
        quoteCmdExeToken(batchPath!),
        ...restArgs.map(quoteCmdExeToken),
      ].join(' ');
      spawnCommand = command;
      spawnArgs = ['/d', '/s', '/c', `"${innerCmd}"`];
      windowsVerbatimArguments = true;
    }

    const child = spawn(spawnCommand, spawnArgs, {
      cwd: options.cwd,
      shell: options.useShell ?? false,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activeSubprocesses.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      activeSubprocesses.delete(child);
      killProcessTree(child);
      reject(new LLMTimeoutError(`LLM CLI command timed out after ${options.timeoutMs}ms: ${command}`));
    }, options.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });

    child.on('error', (err) => {
      activeSubprocesses.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      activeSubprocesses.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if process exits early; `close` handler surfaces the error
    });
    child.stdin.write(stdinText, 'utf8');
    child.stdin.end();
  });
}

/**
 * Agent Harness CLI provider supporting:
 *   - `agy`:       stdin -> `agy --disable-slash-commands --output-format text --effort <effort> --print-timeout <sec>s [--model <m>]`
 *   - `codeagent`: stdin -> `codeagent -p --output-format text [--model <m>]`
 *   - `claude`:    stdin -> `claude -p --output-format text [--model <m>]`
 *   - `codex`:     stdin -> `codex exec [--model <m>] -`
 */
class HarnessCliProvider implements GlossaryLLMProvider {
  readonly name: HarnessProviderName;
  readonly model?: string;
  private readonly resolved: ResolvedBinary;
  private readonly effort: string;
  private readonly timeoutMs: number;
  private readonly cwd?: string;
  private readonly onProgress?: (message: string) => void;
  /** Degradable optional flags discovered to be unsupported by this CLI binary */
  private readonly unsupportedFlags = new Set<string>();

  constructor(
    name: HarnessProviderName,
    config: GlossaryProviderConfig,
  ) {
    const resolved = resolveHarnessBinary(name, config.llmBin);
    if (!resolved) {
      const checked = config.llmBin
        ? `explicit path "${config.llmBin}"`
        : HARNESS_BINARY_ALIASES[name].join(', ');
      throw new Error(`Agent harness CLI "${name}" was not found (checked: ${checked}).`);
    }
    this.name = name;
    this.model = config.model;
    this.resolved = resolved;
    this.effort = config.effort ?? 'low';
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.cwd = config.cwd;
    this.onProgress = config.onProgress;
  }

  async complete(prompt: string): Promise<LLMCallResult> {
    const start = Date.now();
    const maxAttempts = DEGRADABLE_HARNESS_FLAGS[this.name].size + 1;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const harnessArgs = buildHarnessArgs(this.name, {
        model: this.model,
        effort: this.effort,
        timeoutMs: this.timeoutMs,
        unsupportedFlags: this.unsupportedFlags,
      });
      const passedDegradable = getPassedDegradableFlags(this.name, harnessArgs);
      const cliArgs = [...this.resolved.prefixArgs, ...harnessArgs];

      const res = await runSubprocessWithStdin(this.resolved.command, cliArgs, prompt, {
        timeoutMs: this.timeoutMs,
        cwd: this.cwd,
        useShell: this.resolved.useShell,
        isWindowsBatch: this.resolved.isWindowsBatch,
      });

      if (res.exitCode === 0) {
        return {
          text: res.stdout.trim(),
          provider: this.name,
          model: this.model,
          durationMs: Date.now() - start,
        };
      }

      const combinedOutput = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join('\n');
      const rejectedFlags = detectUnsupportedHarnessFlags(combinedOutput, passedDegradable);
      if (rejectedFlags.length > 0) {
        const newlyDiscovered = rejectedFlags.filter((flag) => !this.unsupportedFlags.has(flag));
        for (const flag of rejectedFlags) {
          this.unsupportedFlags.add(flag);
        }
        if (newlyDiscovered.length > 0) {
          this.onProgress?.(
            `Harness "${this.name}" (${this.resolved.resolvedPath}) does not support ${newlyDiscovered.join(', ')}; retrying without ${newlyDiscovered.length === 1 ? 'it' : 'them'} for older CLI compatibility.`,
          );
        }
        continue;
      }

      const errDetail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      lastError = new Error(
        `Harness "${this.name}" (${this.resolved.resolvedPath}) failed (exit ${res.exitCode}): ${errDetail.slice(0, 500)}`,
      );
      throw lastError;
    }

    throw lastError ?? new Error(`Harness "${this.name}" (${this.resolved.resolvedPath}) failed after flag compatibility retries.`);
  }
}

/**
 * Custom shell command provider (`--provider cmd --llm-cmd "..."`).
 * Pipes the prompt to stdin and reads the response from stdout.
 */
class CustomCmdProvider implements GlossaryLLMProvider {
  readonly name: GlossaryLLMProviderName = 'cmd';
  readonly model?: string;
  private readonly cmd: string;
  private readonly timeoutMs: number;
  private readonly cwd?: string;

  constructor(config: GlossaryProviderConfig) {
    if (!config.llmCmd || !config.llmCmd.trim()) {
      throw new Error('Provider "cmd" requires --llm-cmd "<command>".');
    }
    this.cmd = config.llmCmd.trim();
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.cwd = config.cwd;
  }

  async complete(prompt: string): Promise<LLMCallResult> {
    const start = Date.now();
    const res = await runSubprocessWithStdin(this.cmd, [], prompt, {
      timeoutMs: this.timeoutMs,
      cwd: this.cwd,
      useShell: true,
    });
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      throw new Error(`Custom LLM command failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 500)}`);
    }
    return {
      text: res.stdout.trim(),
      provider: this.name,
      model: this.model,
      durationMs: Date.now() - start,
    };
  }
}

/**
 * OpenAI-compatible HTTP chat completions provider
 * (works with OpenAI, DeepSeek, Qwen/DashScope, vLLM, LiteLLM, enterprise gateways).
 */
class OpenAICompatProvider implements GlossaryLLMProvider {
  readonly name: GlossaryLLMProviderName = 'openai';
  readonly model: string;
  private readonly apiBase: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(config: GlossaryProviderConfig) {
    this.apiBase = (config.apiBase || process.env.OPENAI_BASE_URL || process.env.CODEGRAPH_LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = config.apiKey || process.env.CODEGRAPH_LLM_API_KEY || process.env.OPENAI_API_KEY || '';
    this.model = config.model || process.env.CODEGRAPH_LLM_MODEL || 'gpt-4o-mini';
    this.timeoutMs = config.timeoutMs ?? 120_000;
  }

  async complete(prompt: string): Promise<LLMCallResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;
      const resp = await fetch(`${this.apiBase}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          temperature: 0.1,
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`OpenAI-compatible API returned HTTP ${resp.status}: ${body.slice(0, 400)}`);
      }
      const data = await resp.json() as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content ?? '';
      return {
        text: text.trim(),
        provider: this.name,
        model: this.model,
        durationMs: Date.now() - start,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Local Ollama `/api/chat` provider.
 */
class OllamaProvider implements GlossaryLLMProvider {
  readonly name: GlossaryLLMProviderName = 'ollama';
  readonly model: string;
  private readonly apiBase: string;
  private readonly timeoutMs: number;

  constructor(config: GlossaryProviderConfig) {
    this.apiBase = (config.apiBase || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.model = config.model || process.env.CODEGRAPH_LLM_MODEL || 'qwen2.5-coder:7b';
    this.timeoutMs = config.timeoutMs ?? 120_000;
  }

  async complete(prompt: string): Promise<LLMCallResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await fetch(`${this.apiBase}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          stream: false,
          options: { temperature: 0.1 },
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`Ollama API returned HTTP ${resp.status}: ${body.slice(0, 400)}`);
      }
      const data = await resp.json() as { message?: { content?: string } };
      return {
        text: (data.message?.content ?? '').trim(),
        provider: this.name,
        model: this.model,
        durationMs: Date.now() - start,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Factory creating the requested LLM provider (with `auto` detection prioritizing
 * installed local agent harnesses: agy -> codeagent -> claude -> codex -> openai).
 */
export function createGlossaryLLMProvider(config: GlossaryProviderConfig): GlossaryLLMProvider | null {
  if (config.provider === 'none') return null;

  let chosen: GlossaryLLMProviderName = config.provider;
  if (chosen === 'auto') {
    const detected = detectAvailableProviders();
    if (detected.length === 0) {
      throw new Error(
        'No LLM provider or local agent harness detected (checked: agy, codeagent, claude, codex, OPENAI_API_KEY). '
        + 'Install an agent harness or pass --provider openai/ollama/cmd or --export-prompts for offline batch mode.',
      );
    }
    chosen = detected[0]!;
  }

  switch (chosen) {
    case 'agy':
    case 'codeagent':
    case 'claude':
    case 'codex':
      return new HarnessCliProvider(chosen, config);
    case 'cmd':
      return new CustomCmdProvider(config);
    case 'openai':
      return new OpenAICompatProvider(config);
    case 'ollama':
      return new OllamaProvider(config);
    default:
      throw new Error(`Unsupported glossary LLM provider: ${chosen}`);
  }
}

/**
 * Extract the JSON payload (array or object) from an LLM response that may
 * include markdown code fences or brief surrounding commentary.
 */
export function extractJsonFromLLMText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Empty LLM response.');

  // 1. Try direct JSON.parse
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through */ }

  // 2. Try fenced ```json ... ``` or ``` ... ``` block
  const fenceMatch = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch { /* fall through */ }
  }

  // 3. Scan for outermost balanced JSON array or object
  const firstBracket = trimmed.indexOf('[');
  const firstBrace = trimmed.indexOf('{');
  const startCandidates: Array<{ idx: number; open: string; close: string }> = [];
  if (firstBracket !== -1) startCandidates.push({ idx: firstBracket, open: '[', close: ']' });
  if (firstBrace !== -1) startCandidates.push({ idx: firstBrace, open: '{', close: '}' });
  startCandidates.sort((a, b) => a.idx - b.idx);

  for (const cand of startCandidates) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = cand.idx; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === cand.open) depth++;
      else if (ch === cand.close) {
        depth--;
        if (depth === 0) {
          const slice = trimmed.slice(cand.idx, i + 1);
          try {
            return JSON.parse(slice);
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error(`Could not extract valid JSON from LLM response: ${trimmed.slice(0, 240)}`);
}

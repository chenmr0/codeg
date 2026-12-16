export interface CliSignalAbortOptions {
  /** Suppress stderr status notices (for --quiet mode). */
  quiet?: boolean;
  /** Signals to intercept. Defaults to ['SIGINT', 'SIGTERM']. */
  signals?: readonly NodeJS.Signals[];
  /** Custom stderr sink (primarily for unit tests). */
  write?: (chunk: string) => void;
  /** Custom force-exit callback (primarily for unit tests). */
  forceExit?: (code: number) => void;
  /** Signal emitter (primarily for unit tests). Defaults to process. */
  emitter?: {
    on(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
    off(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  };
}

export interface CliSignalAbortHandle {
  readonly signal: AbortSignal;
  readonly receivedSignal: NodeJS.Signals | null;
  readonly exitCode: number | null;
  dispose(): void;
}

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  return 1;
}

/**
 * Two-stage CLI cancellation helper:
 * - First signal aborts the AbortController so the active operation can unwind,
 *   stop children, and release locks cleanly via its finally blocks.
 * - Second signal removes listeners and forces immediate exit so an
 *   uninterruptible phase cannot wedge the user's terminal.
 */
export function installCliSignalAbort(options: CliSignalAbortOptions = {}): CliSignalAbortHandle {
  const signals = options.signals ?? DEFAULT_SIGNALS;
  const write = options.write ?? (chunk => { process.stderr.write(chunk); });
  const forceExit = options.forceExit ?? (code => { process.exit(code); });
  const emitter = options.emitter ?? process;
  const controller = new AbortController();

  let received: NodeJS.Signals | null = null;
  let code: number | null = null;
  let disposed = false;

  const handlers = new Map<NodeJS.Signals, () => void>();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const [sig, handler] of handlers) {
      emitter.off(sig, handler);
    }
    handlers.clear();
  };

  for (const sig of signals) {
    const handler = (): void => {
      if (received === null) {
        received = sig;
        code = signalExitCode(sig);
        if (!options.quiet) {
          const hint = sig === 'SIGINT' ? ' (press Ctrl+C again to force exit)' : '';
          write(`\nReceived ${sig}, cancelling and releasing lock${hint}...\n`);
        }
        controller.abort(new Error(`Cancelled by ${sig}`));
        return;
      }
      const forceCode = signalExitCode(sig);
      dispose();
      if (!options.quiet) {
        write(`\nReceived second ${sig}; forcing exit.\n`);
      }
      forceExit(forceCode);
    };
    handlers.set(sig, handler);
    emitter.on(sig, handler);
  }

  return {
    signal: controller.signal,
    get receivedSignal() { return received; },
    get exitCode() { return code; },
    dispose,
  };
}

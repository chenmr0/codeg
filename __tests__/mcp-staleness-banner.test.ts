/**
 * Per-file staleness banner on MCP tool responses (issue #403).
 *
 * The watcher tracks every file event since the last successful sync; the
 * tool dispatcher intersects "files referenced in this response" with that
 * pending set and prepends a banner ("⚠️ Some files referenced below were
 * edited since the last index sync…"). Pending files outside the current
 * response stay silent; codegraph_status owns the project-wide list.
 *
 * No auto-flush, no static wait — the response is instant and the agent
 * decides whether to Read the specific stale file. These tests exercise
 * the full real path: real CodeGraph index + real ToolHandler.execute().
 *
 * **Event delivery uses a synthetic seam** (`__emitWatchEventForTests`): the
 * real native fs.watch (FSEvents/inotify) delivery is non-deterministic under
 * parallel vitest execution and produced a consistent ~30% failure rate on
 * these tests when run inside the full suite. The seam drives the watcher's
 * pending-set pipeline directly so the tests synthesize file events
 * deterministically. The watcher's actual debounce timer (real setTimeout) is
 * left untouched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { mentionsPath, ToolHandler } from '../src/mcp/tools';
import { __emitWatchEventForTests } from '../src/sync/watcher';

function waitFor(condition: () => boolean, timeoutMs = 2000, intervalMs = 25): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (condition()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe('MCP staleness banner', () => {
  let testDir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeEach(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-stale-banner-'));
    fs.mkdirSync(path.join(testDir, 'src'));
    // Three isolated files with no cross-references — keeps each test's
    // "which path does the response mention?" assertion unambiguous. If the
    // files shared imports/calls, codegraph_search responses would surface
    // multiple file paths and the banner-vs-footer split would be racy.
    fs.writeFileSync(
      path.join(testDir, 'src', 'alpha-only.ts'),
      'export function alphaOnly() { return 1; }\n',
    );
    fs.writeFileSync(
      path.join(testDir, 'src', 'bravo-only.ts'),
      'export function bravoOnly() { return 2; }\n',
    );
    fs.writeFileSync(
      path.join(testDir, 'src', 'charlie-only.ts'),
      'export function charlieOnly() { return 3; }\n',
    );

    cg = CodeGraph.initSync(testDir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try { handler?.closeAll(); } catch { /* ignore */ }
    try { cg.unwatch(); } catch { /* ignore */ }
    try {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    } catch { /* ignore */ }
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('prepends a calm per-file staleness note when the response references a pending file', async () => {
    // Long debounce so the edit lingers in pendingFiles while we query.
    cg.watch({ debounceMs: 4000, inertForTests: true });
    await cg.waitUntilWatcherReady();

    // Real disk write so a later sync (if it fires) sees the new content,
    // plus a synthesized event so the watcher's pendingFiles set
    // updates immediately without waiting on OS-level event delivery.
    fs.writeFileSync(
      path.join(testDir, 'src', 'alpha-only.ts'),
      'export function alphaOnly() { return 99; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/alpha-only.ts');

    await waitFor(() => cg.getPendingFiles().some((p) => p.path === 'src/alpha-only.ts'));

    const res = await handler.execute('search', { query: 'alphaOnly' });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;

    // Calm blockquote note (no alarmist warning glyph) + filename + actionable instruction.
    expect(text.startsWith('> Note:')).toBe(true);
    expect(text).not.toContain('⚠️');
    expect(text).toContain('src/alpha-only.ts');
    expect(text).toMatch(/edited \d+ms ago/);
    expect(text).toMatch(/read only the required range directly/i);
    // The actual result must still follow the note.
    expect(text).toMatch(/alphaOnly/);
  });

  it('stays silent when pending files are not referenced by the response', async () => {
    cg.watch({ debounceMs: 4000, inertForTests: true });
    await cg.waitUntilWatcherReady();

    // Edit bravo-only.ts but search for the alphaOnly symbol, whose hit is
    // only in alpha-only.ts. The two files share no imports/calls so the
    // response text won't mention bravo-only.ts.
    fs.writeFileSync(
      path.join(testDir, 'src', 'bravo-only.ts'),
      'export function bravoOnly() { return 22; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/bravo-only.ts');
    await waitFor(() => cg.getPendingFiles().some((p) => p.path === 'src/bravo-only.ts'));

    const res = await handler.execute('search', { query: 'alphaOnly' });
    const text = res.content[0].text;

    expect(text.startsWith('> Note:')).toBe(false);
    expect(text).not.toContain('⚠️');
    expect(text).not.toMatch(/elsewhere in this project are pending index sync/);
    expect(text).not.toContain('src/bravo-only.ts');
  });

  it('propagates startup catch-up state into per-file staleness notes without warning on unrelated files', async () => {
    cg.watch({ debounceMs: 4000, inertForTests: true });
    await cg.waitUntilWatcherReady();

    fs.writeFileSync(
      path.join(testDir, 'src', 'alpha-only.ts'),
      'export function alphaOnly() { return 123; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/alpha-only.ts');
    await waitFor(() => cg.getPendingFiles().some((p) => p.path === 'src/alpha-only.ts'));

    handler.setCatchUpGate(new Promise<void>(() => {}), 0);

    // Referenced pending file gets the calm note WITHOUT claiming unlisted files are fresh.
    const hit = await handler.execute('search', { query: 'alphaOnly' });
    expect(hit.isError).toBeFalsy();
    const hitText = hit.content[0].text;
    expect(hitText.startsWith('> Note:')).toBe(true);
    expect(hitText).not.toContain('⚠️');
    expect(hitText).toContain('src/alpha-only.ts');
    expect(hitText).toMatch(/watcher-confirmed pending files/i);
    expect(hitText).toMatch(/Background startup refresh is also in progress/i);
    expect(hitText).not.toMatch(/Every unlisted file.*fresh/i);

    // Unrelated file stays completely quiet even while catch-up is pending.
    const unrelated = await handler.execute('search', { query: 'bravoOnly' });
    expect(unrelated.isError).toBeFalsy();
    expect(unrelated.content[0].text.startsWith('> Note:')).toBe(false);
    expect(unrelated.content[0].text).not.toContain('⚠️');
  });

  it('matches referenced paths on token boundaries rather than raw substrings', () => {
    expect(mentionsPath('`src/app.ts:12`', 'src/app.ts')).toBe(true);
    expect(mentionsPath('### src/app.ts (render)', 'src/app.ts')).toBe(true);
    expect(mentionsPath('[src/app.ts:未知]', 'src/app.ts')).toBe(true);
    expect(mentionsPath('`src/app.tsx:12`', 'src/app.ts')).toBe(false);
    expect(mentionsPath('`other/src/app.ts:12`', 'src/app.ts')).toBe(false);
    expect(mentionsPath('`api.hpp:3`', 'api.h')).toBe(false);
  });

  it('does not duplicate a staleness note when explore already reports on-disk drift for that file', async () => {
    cg.watch({ debounceMs: 4000, inertForTests: true });
    await cg.waitUntilWatcherReady();

    fs.writeFileSync(
      path.join(testDir, 'src', 'alpha-only.ts'),
      'export function alphaOnly() { return 999; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/alpha-only.ts');
    await waitFor(() => cg.getPendingFiles().some((p) => p.path === 'src/alpha-only.ts'));

    // Exercise execute('explore') -> withStalenessNotice dedup without relying on
    // optional glossary runtime dependencies.
    vi.spyOn(handler as unknown as { handleExplore: (args: Record<string, unknown>) => Promise<unknown> }, 'handleExplore')
      .mockResolvedValueOnce({
        content: [{
          type: 'text',
          text: [
            '### src/alpha-only.ts (alphaOnly · ⚠ changed since last index sync — source below is current; the symbol list may be outdated)',
            '```ts',
            '1\texport function alphaOnly() { return 999; }',
            '```',
            '',
            '> ⚠ Changed on disk after the last index sync: src/alpha-only.ts. Line numbers referencing this file elsewhere in this response (flow steps, blast radius, symbol lists) may be shifted until that project\'s next sync re-indexes it.',
          ].join('\n'),
        }],
      });

    const res = await handler.execute('explore', { query: 'alphaOnly' });
    expect(res.isError, res.content[0]?.text).toBeFalsy();
    const text = res.content[0].text;
    expect(text).toContain('return 999;');
    expect(text).toContain('Changed on disk after the last index sync: src/alpha-only.ts');
    expect(text.startsWith('> Note:')).toBe(false);

    // A second pending file mentioned only outside explore's drift epilogue still gets the calm note,
    // without repeating the already-reported drifted file.
    fs.writeFileSync(
      path.join(testDir, 'src', 'bravo-only.ts'),
      'export function bravoOnly() { return 888; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/bravo-only.ts');
    await waitFor(() => cg.getPendingFiles().some((p) => p.path === 'src/bravo-only.ts'));

    vi.spyOn(handler as unknown as { handleExplore: (args: Record<string, unknown>) => Promise<unknown> }, 'handleExplore')
      .mockResolvedValueOnce({
        content: [{
          type: 'text',
          text: [
            'Flow: `alphaOnly` (`src/alpha-only.ts:1`) → `bravoOnly` (`src/bravo-only.ts:1`)',
            '',
            '> ⚠ Changed on disk after the last index sync: src/alpha-only.ts. Line numbers referencing this file elsewhere in this response (flow steps, blast radius, symbol lists) may be shifted until that project\'s next sync re-indexes it.',
          ].join('\n'),
        }],
      });

    const mixed = await handler.execute('explore', { query: 'alphaOnly bravoOnly' });
    expect(mixed.isError, mixed.content[0]?.text).toBeFalsy();
    const mixedText = mixed.content[0].text;
    expect(mixedText.startsWith('> Note:')).toBe(true);
    const noteBlock = mixedText.split('\n\n')[0]!;
    expect(noteBlock).toContain('src/bravo-only.ts');
    expect(noteBlock).not.toContain('src/alpha-only.ts');
  });

  it('drops the note once the sync completes and clears the pending entry', async () => {
    cg.watch({ debounceMs: 200, inertForTests: true });
    await cg.waitUntilWatcherReady();

    fs.writeFileSync(
      path.join(testDir, 'src', 'alpha-only.ts'),
      'export function alphaOnly() { return 7; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/alpha-only.ts');
    // Wait through debounce (200ms) + sync; pendingFiles drains back to empty.
    await waitFor(() => cg.getPendingFiles().length === 0, 3000);

    const res = await handler.execute('search', { query: 'alphaOnly' });
    const text = res.content[0].text;
    expect(text.startsWith('> Note:')).toBe(false);
    expect(text).not.toContain('⚠️');
    expect(text).not.toMatch(/elsewhere in this project are pending index sync/);
  });

  it('lists pending files under "Pending sync" in codegraph_status', async () => {
    cg.watch({ debounceMs: 4000, inertForTests: true });
    await cg.waitUntilWatcherReady();

    fs.writeFileSync(
      path.join(testDir, 'src', 'charlie-only.ts'),
      'export function charlieOnly() { return 33; }\n',
    );
    __emitWatchEventForTests(testDir, 'src/charlie-only.ts');
    await waitFor(() => cg.getPendingFiles().some((p) => p.path === 'src/charlie-only.ts'));

    const res = await handler.execute('status', {});
    const text = res.content[0].text;
    expect(text).toContain('### Pending sync:');
    expect(text).toContain('src/charlie-only.ts');
    // Status embeds the info first-class, so the auto-banner is suppressed.
    expect(text.startsWith('> Note:')).toBe(false);
    expect(text.startsWith('⚠️')).toBe(false);
  });

  it('returns zero pending files when no watcher is active', () => {
    expect(cg.getPendingFiles()).toEqual([]);
  });
});

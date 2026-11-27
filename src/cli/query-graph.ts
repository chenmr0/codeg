import type CodeGraph from '../index';
import { SchemaMigrationRequiredError } from '../db';
import { PortableBusyError } from '../sync/portable/protocol';
import { hasIndexForOpen } from '../directory';

/** A live publisher is evidence of an existing project, not an absent index.
 * Actual query admission below waits for its publication fence. */
export function isQueryProject(projectPath: string): boolean {
  try { return hasIndexForOpen(projectPath); }
  catch (error) {
    if (error instanceof PortableBusyError) return true;
    throw error;
  }
}

async function migrateSchemaOnce(
  Graph: typeof CodeGraph,
  projectPath: string,
  schemaError: SchemaMigrationRequiredError,
): Promise<void> {
  let writer: CodeGraph | undefined;
  try {
    writer = await Graph.open(projectPath);
  } catch (upgradeError) {
    if (upgradeError instanceof PortableBusyError) throw upgradeError;
    const detail = upgradeError instanceof Error ? upgradeError.message : String(upgradeError);
    throw new Error(
      `Index schema v${schemaError.foundVersion} requires upgrade to v${schemaError.expectedVersion}, ` +
      `but automatic migration failed (${detail}). Run "codegraph sync" in a writable checkout.`,
    );
  } finally {
    if (writer) {
      writer.close();
      await writer.whenIdle();
    }
  }
}

/** Open an unpinned read-only facade for CLI commands that delegate read-pin
 * ownership (e.g. ToolHandler). Retries publication-window busy states and
 * transparently applies additive schema migrations on upgraded databases. */
export async function openQueryFacade(
  Graph: typeof CodeGraph,
  projectPath: string,
): Promise<CodeGraph> {
  const deadline = performance.now() + 2000;
  let migrated = false;
  while (true) {
    try {
      return await Graph.open(projectPath, { readOnly: true });
    } catch (error) {
      if (!migrated && error instanceof SchemaMigrationRequiredError) {
        try {
          await migrateSchemaOnce(Graph, projectPath, error);
          migrated = true;
          continue;
        } catch (upgradeError) {
          if (upgradeError instanceof PortableBusyError && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
            continue;
          }
          throw upgradeError;
        }
      }
      if (!(error instanceof PortableBusyError) || performance.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

/** Admit the entire CLI query to one database generation, not each individual
 * method call. Only admission is retried: never replay output or a write. */
export async function openQueryGraph(
  Graph: typeof CodeGraph,
  projectPath: string,
): Promise<CodeGraph> {
  const deadline = performance.now() + 2000;
  let migrated = false;
  while (true) {
    let owner: CodeGraph | undefined;
    try {
      owner = await Graph.open(projectPath, { readOnly: true });
      if (!owner.isPortableStorage()) return owner;
      const pin = owner.acquirePortableRead();
      const facade = owner;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { pin.release(); } finally { facade.close(); }
      };
      return new Proxy(pin.graph, {
        get(target, key) {
          if (key === 'close' || key === 'destroy') return close;
          if (key === 'whenIdle') return () => facade.whenIdle();
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    } catch (error) {
      if (owner) { owner.close(); await owner.whenIdle(); }
      if (!migrated && error instanceof SchemaMigrationRequiredError) {
        try {
          await migrateSchemaOnce(Graph, projectPath, error);
          migrated = true;
          continue;
        } catch (upgradeError) {
          if (upgradeError instanceof PortableBusyError && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
            continue;
          }
          throw upgradeError;
        }
      }
      if (!(error instanceof PortableBusyError) || performance.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

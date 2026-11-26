/**
 * Simple LRU cache with O(1) recency tracking via an intrusive doubly-linked
 * list (#3148).
 *
 * Used by ReferenceResolver to bound the per-resolver caches that
 * previously grew without limit and OOM'd on large codebases (20k+
 * files). Moving an entry on `get` is a few pointer writes — no Map
 * delete/re-insert churn or tombstone rehashing on hot cache hits.
 */
interface LRUEntry<K, V> {
  key: K;
  value: V;
  older: LRUEntry<K, V> | null;
  newer: LRUEntry<K, V> | null;
}

export class LRUCache<K, V> {
  private readonly max: number;
  private readonly store = new Map<K, LRUEntry<K, V>>();
  private oldest: LRUEntry<K, V> | null = null;
  private newest: LRUEntry<K, V> | null = null;

  constructor(max: number) {
    if (!Number.isFinite(max) || max <= 0) {
      throw new Error(`LRUCache max must be a positive finite number, got ${max}`);
    }
    this.max = Math.floor(max);
  }

  get size(): number {
    return this.store.size;
  }

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (entry === undefined) return undefined;
    this.touch(entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.store.has(key);
  }

  set(key: K, value: V): void {
    const entry = this.store.get(key);
    if (entry !== undefined) {
      entry.value = value;
      this.touch(entry);
      return;
    }
    if (this.store.size >= this.max && this.oldest !== null) {
      this.store.delete(this.oldest.key);
      this.unlink(this.oldest);
    }
    const added: LRUEntry<K, V> = { key, value, older: this.newest, newer: null };
    if (this.newest !== null) this.newest.newer = added;
    else this.oldest = added;
    this.newest = added;
    this.store.set(key, added);
  }

  clear(): void {
    this.store.clear();
    this.oldest = null;
    this.newest = null;
  }

  /** Make an entry the most recently used. */
  private touch(entry: LRUEntry<K, V>): void {
    if (entry === this.newest) return;
    this.unlink(entry);
    entry.older = this.newest;
    entry.newer = null;
    this.newest!.newer = entry;
    this.newest = entry;
  }

  private unlink(entry: LRUEntry<K, V>): void {
    if (entry.older !== null) entry.older.newer = entry.newer;
    else this.oldest = entry.newer;
    if (entry.newer !== null) entry.newer.older = entry.older;
    else this.newest = entry.older;
  }
}

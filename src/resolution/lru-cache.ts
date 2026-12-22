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
  weight: number;
  older: LRUEntry<K, V> | null;
  newer: LRUEntry<K, V> | null;
}

export interface LRUCacheOptions<V> {
  /** Optional total-weight budget across all cached entries. */
  maxWeight?: number;
  /** Weight function used when `maxWeight` is finite. */
  weightOf?: (value: V) => number;
}

export class LRUCache<K, V> {
  private readonly max: number;
  private readonly maxWeight: number;
  private readonly weightOf?: (value: V) => number;
  private readonly store = new Map<K, LRUEntry<K, V>>();
  private oldest: LRUEntry<K, V> | null = null;
  private newest: LRUEntry<K, V> | null = null;
  private currentWeight = 0;

  constructor(max: number, options?: LRUCacheOptions<V>) {
    if (!Number.isFinite(max) || max <= 0) {
      throw new Error(`LRUCache max must be a positive finite number, got ${max}`);
    }
    this.max = Math.floor(max);
    if (options?.maxWeight !== undefined) {
      if (!Number.isFinite(options.maxWeight) || options.maxWeight <= 0) {
        throw new Error(`LRUCache maxWeight must be a positive finite number, got ${options.maxWeight}`);
      }
      this.maxWeight = options.maxWeight;
      this.weightOf = options.weightOf;
    } else {
      this.maxWeight = Infinity;
    }
  }

  get size(): number {
    return this.store.size;
  }

  get totalWeight(): number {
    return this.currentWeight;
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
    const weight = this.weightOf ? Math.max(0, this.weightOf(value)) : 1;
    const entry = this.store.get(key);
    if (entry !== undefined) {
      this.currentWeight += weight - entry.weight;
      entry.value = value;
      entry.weight = weight;
      this.touch(entry);
      this.evictOverBudget(entry);
      return;
    }
    const added: LRUEntry<K, V> = { key, value, weight, older: this.newest, newer: null };
    if (this.newest !== null) this.newest.newer = added;
    else this.oldest = added;
    this.newest = added;
    this.store.set(key, added);
    this.currentWeight += weight;
    this.evictOverBudget(added);
  }

  clear(): void {
    this.store.clear();
    this.oldest = null;
    this.newest = null;
    this.currentWeight = 0;
  }

  private evictOverBudget(keep: LRUEntry<K, V>): void {
    while (
      (this.store.size > this.max || this.currentWeight > this.maxWeight) &&
      this.oldest !== null &&
      this.oldest !== keep
    ) {
      const victim = this.oldest;
      this.store.delete(victim.key);
      this.currentWeight -= victim.weight;
      this.unlink(victim);
    }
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

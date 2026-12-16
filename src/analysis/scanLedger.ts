/**
 * Per-file scan bookkeeping for a host that scans while the user types: the latest stored result of each file, and the order in which
 * its scans started and finished. Has no editor dependency, so the rules can be tested without one.
 */
export interface ScanLedger<T> {
  /** Latest stored result per key. */
  readonly states: Map<string, T>;
  /** Numbers a scan of `key` when it starts. */
  begin(key: string): number;
  /** Stores the result unless a scan that started later has already stored its own: an older result never replaces a newer one. */
  commit(key: string, seq: number, state: T): boolean;
  /** Drops every scan of `key` that is still running; their results will not be stored. The stored result stays. */
  cancel(key: string): void;
  /** Forgets everything about `key`: its result and its scan order. True when a result was dropped. */
  forget(key: string): boolean;
  /** Forgets every key for which `keep` is false. Returns the keys dropped. */
  retain(keep: (key: string) => boolean): string[];
}

export function createScanLedger<T>(): ScanLedger<T> {
  const states = new Map<string, T>();
  /** One counter for every key, never reset: a number is never handed out twice, so a scan from before a `forget` is always older. */
  let clock = 0;
  const committed = new Map<string, number>();
  /** Keys with a scan begun since they were last forgotten (a scan may still be running). */
  const begun = new Set<string>();
  /** Scans numbered at or below this were started before the key was forgotten, so they may not commit. */
  const floor = new Map<string, number>();
  const ledger: ScanLedger<T> = {
    states,
    begin(key) {
      begun.add(key);
      return ++clock;
    },
    commit(key, seq, state) {
      if (seq <= (floor.get(key) ?? 0)) return false;
      if (seq < (committed.get(key) ?? 0)) return false;
      committed.set(key, seq);
      states.set(key, state);
      return true;
    },
    cancel(key) {
      committed.set(key, ledger.begin(key));
    },
    forget(key) {
      floor.set(key, ++clock);
      committed.delete(key);
      begun.delete(key);
      return states.delete(key);
    },
    retain(keep) {
      const dropped: string[] = [];
      for (const key of new Set([...states.keys(), ...committed.keys(), ...begun])) {
        if (keep(key)) continue;
        ledger.forget(key);
        dropped.push(key);
      }
      return dropped;
    },
  };
  return ledger;
}

/**
 * Drops the results of keys whose file is gone. A key in `keep` (open in an editor) is never dropped and never checked; every other key
 * is dropped when `exists` says false. Returns the keys dropped.
 */
export async function pruneMissing<T>(ledger: ScanLedger<T>, keep: ReadonlySet<string>, exists: (key: string) => Promise<boolean>): Promise<string[]> {
  const gone = new Set<string>();
  await Promise.all([...ledger.states.keys()].filter((k) => !keep.has(k)).map(async (k) => { if (!(await exists(k))) gone.add(k); }));
  return ledger.retain((k) => !gone.has(k));
}

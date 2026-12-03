import type { DirectSharingApi, OutgoingGrant, OutgoingPublication } from './direct-grants';

export type InventoryStatus = 'idle' | 'loading' | 'ready' | 'error';

type Outcome = { ok: true; grants: OutgoingGrant[]; publications: OutgoingPublication[] } | { ok: false };

// The session's single owner of outgoing share state. Reads and revokes may overlap,
// so a read never restores a grant this session has seen removed.
export function outgoingInventory(sharing: DirectSharingApi) {
  let grants = $state<OutgoingGrant[]>([]);
  let publications = $state<OutgoingPublication[]>([]);
  let status = $state<InventoryStatus>('idle');
  let loaded = $state(false);
  let controller: AbortController | null = null;
  let shown: AbortController | null = null;
  const removed = new Set<string>();

  /**
   * Starts a read that changes nothing shown until `commit()`, so a route can fetch
   * while its retained frame stays as it was. `signal` ends the read with its owner.
   */
  function read(signal?: AbortSignal) {
    controller?.abort();
    const own = controller = new AbortController();
    if (signal?.aborted) own.abort();
    else signal?.addEventListener('abort', () => own.abort(), { once: true });
    let outcome: Outcome | null = null;
    const response = sharing.outgoing(own.signal).then(
      (result): Outcome => ({ ok: true, ...result }),
      (): Outcome => ({ ok: false }),
    ).then(value => outcome = value);

    function apply(value: Outcome): boolean {
      if (controller !== own) return false;
      controller = null;
      if (value.ok) {
        grants = value.grants.filter(grant => !removed.has(grant.id));
        publications = value.publications;
        status = 'ready'; loaded = true;
        return true;
      }
      status = own.signal.aborted ? (loaded ? 'ready' : 'idle') : 'error';
      return false;
    }

    return {
      settled: response.then(() => {}),
      /** Shows the result now if it has arrived, otherwise loading until it does. */
      commit(): Promise<boolean> {
        if (controller !== own) return Promise.resolve(false);
        shown = own;
        if (outcome) return Promise.resolve(apply(outcome));
        status = 'loading';
        return response.then(apply);
      },
    };
  }

  function cancel(): void {
    if (!controller) return;
    controller.abort();
    // A committed read settles its own status; an uncommitted one may sit behind an older 'loading'.
    if (controller !== shown && status === 'loading') status = loaded ? 'ready' : 'idle';
  }

  return {
    get grants() { return grants; },
    get publications() { return publications; },
    get status() { return status; },
    /** True once a read has succeeded in this session. */
    get loaded() { return loaded; },
    read,
    load: (signal?: AbortSignal) => read(signal).commit(),
    cancel,
    /** Records a grant the server confirmed is gone. */
    remove(id: string): void {
      removed.add(id);
      grants = grants.filter(grant => grant.id !== id);
    },
    reset(): void {
      cancel(); controller = null; removed.clear();
      grants = []; publications = []; status = 'idle'; loaded = false;
    },
  };
}

export type OutgoingInventory = ReturnType<typeof outgoingInventory>;
export type OutgoingRead = ReturnType<OutgoingInventory['read']>;

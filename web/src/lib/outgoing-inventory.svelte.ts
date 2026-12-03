import type { DirectSharingApi, OutgoingGrant, OutgoingPublication } from './direct-grants';

export type InventoryStatus = 'idle' | 'loading' | 'ready' | 'error';

// The session's single owner of outgoing share state. Reads and revokes may overlap,
// so a read never restores a grant this session has seen removed.
export function outgoingInventory(sharing: DirectSharingApi) {
  let grants = $state<OutgoingGrant[]>([]);
  let publications = $state<OutgoingPublication[]>([]);
  let status = $state<InventoryStatus>('idle');
  let loaded = $state(false);
  let controller: AbortController | null = null;
  const removed = new Set<string>();

  async function load(): Promise<boolean> {
    controller?.abort();
    const own = controller = new AbortController();
    status = 'loading';
    try {
      const result = await sharing.outgoing(own.signal);
      if (controller !== own) return false;
      grants = result.grants.filter(grant => !removed.has(grant.id));
      publications = result.publications;
      status = 'ready'; loaded = true;
      return true;
    } catch {
      if (controller !== own) return false;
      status = own.signal.aborted ? (loaded ? 'ready' : 'idle') : 'error';
      return false;
    } finally {
      if (controller === own) controller = null;
    }
  }

  function cancel(): void {
    controller?.abort();
  }

  return {
    get grants() { return grants; },
    get publications() { return publications; },
    get status() { return status; },
    /** True once a read has succeeded in this session. */
    get loaded() { return loaded; },
    load,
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

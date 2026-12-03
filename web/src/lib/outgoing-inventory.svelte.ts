import type { DirectSharingApi, OutgoingGrant, OutgoingPublication } from './direct-grants';

export type InventoryStatus = 'idle' | 'loading' | 'ready' | 'error';

type Outcome = { ok: true; grants: OutgoingGrant[]; publications: OutgoingPublication[] } | { ok: false };

// The session's single owner of outgoing share state. One rule applies every read:
// the newest read's result is shown when it arrives, unless a pending route holds
// the view, in which case it is shown when that route commits. Reads and revokes
// may overlap, so a read never restores a grant this session has seen removed.
export function outgoingInventory(sharing: DirectSharingApi) {
  let grants = $state<OutgoingGrant[]>([]);
  let publications = $state<OutgoingPublication[]>([]);
  let status = $state<InventoryStatus>('idle');
  let loaded = $state(false);
  let controller: AbortController | null = null;
  let arrival: Promise<void> = Promise.resolve();
  let held = false;
  let pending: Outcome | null = null;
  // Callers wait for the next result shown, from whichever read is newest by then.
  let waiters: ((applied: boolean) => void)[] = [];
  const removed = new Set<string>();

  function settle(applied: boolean): void {
    const current = waiters; waiters = [];
    for (const resolve of current) resolve(applied);
  }

  function apply(value: Outcome): void {
    if (value.ok) {
      grants = value.grants.filter(grant => !removed.has(grant.id));
      publications = value.publications;
      status = 'ready'; loaded = true;
    } else status = 'error';
    settle(value.ok);
  }

  // Ends the current read without showing anything; its callers learn nothing was applied.
  function drop(): void {
    controller?.abort(); controller = null; pending = null;
    if (status === 'loading') status = loaded ? 'ready' : 'idle';
    settle(false);
  }

  /** Starts the newest read. Resolves true once a successful result is shown. */
  function load(signal?: AbortSignal): Promise<boolean> {
    controller?.abort();
    pending = null;
    const own = controller = new AbortController();
    if (!held) status = 'loading';
    const shown = new Promise<boolean>(resolve => {
      waiters.push(resolve);
      if (!signal) return;
      // The caller's view ended: stop waiting, and stop the read if it is still the newest.
      const stop = () => {
        waiters = waiters.filter(item => item !== resolve);
        resolve(false);
        if (controller === own) drop();
      };
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    });
    arrival = sharing.outgoing(own.signal).then(
      (result): Outcome => ({ ok: true, ...result }),
      (): Outcome => ({ ok: false }),
    ).then(value => {
      if (controller !== own || own.signal.aborted) return;
      controller = null;
      if (held) pending = value; else apply(value);
    });
    return shown;
  }

  /** Resolves once the newest read has a result or ends. */
  async function settled(): Promise<void> {
    let seen: Promise<void> | null = null;
    while (seen !== arrival) { seen = arrival; await seen; }
  }

  return {
    get grants() { return grants; },
    get publications() { return publications; },
    get status() { return status; },
    /** True once a read has succeeded in this session. */
    get loaded() { return loaded; },
    load,
    settled,
    /** A route is pending: keep the shown view as it is and stop its current read. */
    hold(): void {
      held = true;
      controller?.abort(); controller = null; pending = null;
    },
    /** The pending route committed. `kept` says whether the view is still shown. */
    release(kept: boolean): void {
      held = false;
      if (!kept) return drop();
      if (pending) { const value = pending; pending = null; apply(value); }
      else if (controller) status = 'loading';
      else drop();
    },
    /** Records a grant the server confirmed is gone. */
    remove(id: string): void {
      removed.add(id);
      grants = grants.filter(grant => grant.id !== id);
    },
    reset(): void {
      held = false; drop(); removed.clear();
      grants = []; publications = []; status = 'idle'; loaded = false;
    },
  };
}

export type OutgoingInventory = ReturnType<typeof outgoingInventory>;

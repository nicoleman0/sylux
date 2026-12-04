<script lang="ts">
  import { onMount, tick } from 'svelte';
  import FileIcon from '@lucide/svelte/icons/file';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import { locationHash } from '$lib/browsing-context';
  import { sharingTitle, type DirectSharingApi, type SharedRoot } from '$lib/direct-grants';
  import RefreshButton from '$lib/RefreshButton.svelte';

  let { sharing, retained, onopen, onrefresh }: {
    sharing: DirectSharingApi;
    retained: boolean;
    onopen: (folder?: string, file?: string, grant?: string) => void;
    onrefresh: () => void;
  } = $props();

  type Incoming =
    | { status: 'loading' | 'failed' }
    | { status: 'loaded'; items: SharedRoot[] };

  const lifetime = new AbortController();
  const { signal } = lifetime;
  let incoming = $state<Incoming>({ status: 'loading' });
  const busy = $derived(incoming.status === 'loading');

  onMount(() => {
    void load();
    return () => lifetime.abort();
  });

  async function load(trigger?: HTMLElement): Promise<void> {
    incoming = { status: 'loading' };
    try {
      const { items } = await sharing.incoming('shared', signal);
      // A retained route keeps its presentation until the next route commits.
      if (signal.aborted || retained) return;
      if (!Array.isArray(items)) throw new Error('Invalid incoming share list');
      const moveFocus = !items.length && trigger === document.activeElement;
      incoming = { status: 'loaded', items };
      if (moveFocus) {
        await tick();
        if (!signal.aborted && !retained && document.activeElement === document.body) {
          document.getElementById('libraries-title')?.focus();
        }
      }
    } catch {
      if (!signal.aborted && !retained) incoming = { status: 'failed' };
    }
  }

  function follow(event: MouseEvent, folder: string, file: string | undefined, grant: string | undefined): void {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onopen(folder, file, grant);
  }
</script>

{#if incoming.status !== 'loaded' || incoming.items.length}
  <section class="grid gap-3" aria-labelledby="library-incoming-title">
    <div class="flex items-center justify-between gap-3">
      <h2 id="library-incoming-title">{sharingTitle('shared')}</h2>
      <RefreshButton label="Refresh shared items" busyLabel="Refreshing shared items…" keepFocus {busy}
        onclick={(event) => { onrefresh(); void load(event.currentTarget as HTMLElement); }} />
    </div>
    {#if incoming.status === 'loading'}
      <p class="text-sm text-muted-foreground" role="status">Loading shared items…</p>
    {:else if incoming.status === 'failed'}
      <p role="alert">Could not load shared items.</p>
    {:else if incoming.status === 'loaded'}
      <ul aria-label="Items shared with me" class="divide-y rounded-lg border">
        {#each incoming.items as { entry, owner, grant_id: grant } (entry.id)}
          {@const folder = entry.kind === 'folder' ? entry.id : ''}
          {@const file = entry.kind === 'file' ? entry.id : undefined}
          <li>
            <a class="flex min-h-11 items-center gap-3 rounded-md px-3 py-2 font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              aria-label={entry.name} aria-describedby={`library-incoming-owner-${entry.id}`}
              href={locationHash({ destination: 'shared', folder, file, grant, query: '', sort: 'name_asc' })}
              onclick={(event) => follow(event, folder, file, grant)}>
              {#if folder}<FolderIcon class="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
              {:else}<FileIcon class="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />{/if}
              <span class="min-w-0 [overflow-wrap:anywhere]">
                {entry.name}
                <span id={`library-incoming-owner-${entry.id}`} class="block text-xs text-muted-foreground">Shared by {owner}</span>
              </span>
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}

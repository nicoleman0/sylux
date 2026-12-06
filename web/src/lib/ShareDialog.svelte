<script lang="ts">
  import { tick } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import type { ApiClient } from './api';
  import DirectShareControls from './DirectShareControls.svelte';
  import type { Entry } from './listing';
  import type { PublicLink } from './public-folder-links';
  import ShareLinks from './ShareLinks.svelte';

  type Method = 'accounts' | 'publication' | 'links';

  let { client, entry, onclose, onchanged, onrowchanged, busy = $bindable(false) }: {
    client: ApiClient;
    entry: Entry | null;
    onclose: () => void;
    onchanged: (id: string, links?: PublicLink[]) => void;
    onrowchanged: (id: string) => void;
    busy?: boolean;
  } = $props();

  const folder = $derived(entry?.kind === 'folder' ? entry : null);
  const methods = $derived<{ id: Method; label: string }[]>(entry ? [
    { id: 'accounts', label: 'Named accounts' },
    ...(folder?.parent_id === null ? [{ id: 'publication', label: 'Signed-in members' } as const] : []),
    { id: 'links', label: 'Anyone with the link' },
  ] : []);
  let selection = $state<Method | null>(null);
  let accountsOpened = $state(false);
  let linksOpened = $state(false);
  const method = $derived(selection ?? (folder ? 'accounts' : 'links'));
  let directBusy = $state('');
  let linkBusy = $state(false);
  let confirmingPublication = $state(false);
  let closeButton = $state<HTMLButtonElement | null>(null);
  $effect(() => { busy = linkBusy || (directBusy !== '' && directBusy !== 'load'); });

  async function close(): Promise<void> {
    if (busy) return;
    if (confirmingPublication) {
      confirmingPublication = false;
      await tick();
      document.getElementById('review-publication')?.focus();
    } else onclose();
  }

  function select(id: Method): void {
    if (busy) return;
    confirmingPublication = false;
    if (method === 'links' || id === 'links') linksOpened = true;
    if (id === 'accounts') accountsOpened = true;
    selection = id;
  }
</script>

<Dialog.Root open onOpenChange={(open) => { if (!open) void close(); }}>
  <Dialog.Content class="max-h-[calc(100dvh-2rem)] min-w-0 gap-4 overflow-y-auto sm:max-w-lg"
    showCloseButton={false} escapeKeydownBehavior={busy ? 'ignore' : 'close'}
    interactOutsideBehavior={busy || confirmingPublication ? 'ignore' : 'close'}
    onEscapeKeydown={(event) => {
      if (confirmingPublication && !busy) {
        event.preventDefault();
        void close();
      }
    }}
    onCloseAutoFocus={(event) => event.preventDefault()}>
    <Dialog.Header class="min-w-0 text-left">
      <Dialog.Title class="[overflow-wrap:anywhere]">{entry ? `Share ${entry.name}` : 'Shared links'}</Dialog.Title>
      <Dialog.Description>
        {#if !entry}
          Review public links to files and folders.
        {:else if method === 'links'}
          {#if folder}
            Anyone with the link can browse this folder and download individual files. They can see files added, restored or replaced, including through WebDAV sync, until the link expires or you revoke it.
          {:else}
            Anyone with a link can download the file until the link expires or you revoke it.
          {/if}
        {:else if method === 'publication'}
          Publishing lists this library under Public for signed-in members. It does not create a link for people without an account.
        {:else if entry.kind === 'file'}
          Accounts you add get read-only access to this file.
        {:else if folder?.parent_id === null}
          Write access lets recipients add, replace, rename, move and send items to your Trash.
        {:else}
          Accounts you add can browse, search and download files in this folder.
        {/if}
      </Dialog.Description>
    </Dialog.Header>
    {#if entry}
      <div role="group" aria-label="Sharing methods" class="flex flex-wrap gap-2 border-b pb-3">
        {#each methods as { id, label } (id)}
          <Button type="button" variant={method === id ? 'secondary' : 'outline'}
            size="sm" class="pointer-coarse:min-h-[var(--control-height-touch)]"
            aria-pressed={method === id} aria-disabled={busy} onclick={() => select(id)}>{label}</Button>
        {/each}
      </div>
      {#if folder || accountsOpened}
        <DirectShareControls {client} {entry} active={method !== 'links'} publication={method === 'publication'}
          onchanged={() => { if (entry) onrowchanged(entry.id); }} bind:busy={directBusy} bind:confirmingPublication />
      {/if}
    {/if}
    {#if method === 'links' || linksOpened}
      <ShareLinks {client} {entry} active={method === 'links'} bind:busy={linkBusy} {onchanged} {onrowchanged}
        onrevokefocus={() => closeButton?.focus()} />
    {/if}
    <Dialog.Footer>
      <Button type="button" variant="outline" bind:ref={closeButton} aria-disabled={busy || confirmingPublication}
        onclick={() => { if (!confirmingPublication) void close(); }}>{folder ? 'Close' : 'Done'}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

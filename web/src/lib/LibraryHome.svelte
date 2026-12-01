<script lang="ts">
  import FolderIcon from '@lucide/svelte/icons/folder';
  import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { HttpError } from '$lib/api';
  import type { Folder } from '$lib/listing';

  let { items, publicFolderIds, pending, retaining, retrying, error, onopen, onretry, onreload, oncreate, onrename, onshare, onpubliclink }: {
    items: Folder[];
    publicFolderIds: ReadonlySet<string>;
    pending: boolean;
    retaining: boolean;
    retrying: boolean;
    error: string;
    onopen: (folder: Folder) => void;
    onretry: () => void;
    onreload: () => void;
    oncreate: (name: string) => Promise<Folder | null>;
    onrename: (folder: Folder, name: string) => Promise<Folder>;
    onshare: (folder: Folder, trigger: HTMLElement) => void;
    onpubliclink: (folder: Folder, trigger: HTMLElement) => void;
  } = $props();

  let open = $state(false);
  let busy = $state(false);
  let name = $state('');
  let formError = $state('');
  let notice = $state('');
  let trigger = $state<HTMLElement | null>(null);
  let target = $state<Folder | null>(null);
  let mustReload = $state(false);

  function openEditor(button: HTMLElement, folder: Folder | null = null): void {
    if (pending || error) return;
    trigger = button;
    target = folder;
    name = folder?.name ?? '';
    formError = '';
    notice = '';
    mustReload = false;
    open = true;
  }

  $effect(() => { if (!pending) notice = ''; });

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy || pending || mustReload || !name.trim()) return;
    busy = true;
    formError = '';
    try {
      if (target) {
        const library = await onrename(target, name.trim());
        notice = `Renamed to ${library.name}.`;
        open = false;
      } else {
        const created = await oncreate(name.trim());
        open = false;
        if (created) onopen(created);
      }
    } catch (failure) {
      const code = failure instanceof HttpError ? failure.code : undefined;
      if (code === 'name_conflict') {
        const duplicate = items.some((item) => item.name.normalize('NFC') === name.trim().normalize('NFC'));
        formError = duplicate ? 'You already have a library with this name.' : 'This library name is already in use or reserved for an existing connection.';
      } else if (code === 'invalid_name') formError = 'Enter a library name without slashes or control characters, up to 255 bytes.';
      else {
        mustReload = true;
        formError = code === 'stale_etag'
          ? 'This library changed. Close this dialog to reload Libraries.'
          : 'Could not confirm the change. Close this dialog to check Libraries before trying again.';
      }
    } finally {
      busy = false;
    }
  }

  function openFromLink(event: MouseEvent, folder: Folder): void {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onopen(folder);
  }
</script>

<div class="flex flex-wrap items-center justify-between gap-3" inert={retrying}>
  <h1 id="libraries-title" tabindex="-1">Libraries</h1>
  <Button disabled={(pending && !retaining) || !!error} onclick={(event) => openEditor(event.currentTarget)}>
    <PlusIcon />New library
  </Button>
</div>
{#if error}
  <p role="alert">{error}</p>
  <Button variant="outline" class="justify-self-start aria-disabled:opacity-50" aria-busy={retrying}
    aria-disabled={retrying || undefined} onclick={() => { if (!pending) onretry(); }}>
    {#if retrying}<LoaderCircleIcon class="motion-safe:animate-spin" aria-hidden="true" />{/if}Try again
  </Button>
{:else}
  {#if notice}<p role="status" class="text-sm break-words">{notice}</p>{/if}
  {#if items.length}
    <ul aria-label="Libraries" class="divide-y rounded-lg border">
      {#each items as folder (folder.id)}
        <li class="grid sm:flex sm:items-center sm:gap-x-2 sm:pr-2">
          <a class="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md px-3 py-2 font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
            href={`#files/${encodeURIComponent(folder.id)}`} onclick={(event) => openFromLink(event, folder)}>
            <FolderIcon class="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 [overflow-wrap:anywhere]">{folder.name}</span>
          </a>
          <div class="flex flex-wrap items-center px-2 pb-1 sm:p-0">
            <Button variant="ghost" size="sm" class="min-h-11 sm:min-h-0" aria-label={`Rename ${folder.name}`} onclick={(event) => openEditor(event.currentTarget, folder)}>Rename</Button>
            <Button variant="ghost" size="sm" class="min-h-11 sm:min-h-0"
              aria-label={publicFolderIds.has(folder.id) ? `Public link active for ${folder.name}. Manage public links` : `Public link for ${folder.name}`}
              onclick={(event) => onpubliclink(folder, event.currentTarget)}>{publicFolderIds.has(folder.id) ? 'Public link active' : 'Public link'}</Button>
            <Button variant="ghost" size="sm" class="min-h-11 sm:min-h-0" aria-label={`Share ${folder.name}`} onclick={(event) => onshare(folder, event.currentTarget)}>Share</Button>
          </div>
        </li>
      {/each}
    </ul>
  {:else if !pending || retaining}
    <p class="text-muted-foreground">Create a library to store your files and folders.</p>
  {/if}
{/if}

<Dialog.Root {open} onOpenChange={(next) => { if (!busy) open = next; }}>
  <Dialog.Content aria-describedby={undefined} showCloseButton={!busy}
    escapeKeydownBehavior={busy ? 'ignore' : 'close'} interactOutsideBehavior={busy ? 'ignore' : 'close'}
    onCloseAutoFocus={(event) => {
      event.preventDefault();
      if (trigger?.isConnected) trigger.focus();
      if (mustReload && trigger?.isConnected) onreload();
    }}>
    <Dialog.Header><Dialog.Title>{target ? 'Rename library' : 'New library'}</Dialog.Title></Dialog.Header>
    <form class="grid gap-4" onsubmit={save}>
      <div class="grid gap-2">
        <Label for="library-name">Library name</Label>
        <Input id="library-name" maxlength={255} bind:value={name} disabled={busy} required />
      </div>
      {#if formError}<p role="alert">{formError}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" disabled={busy} onclick={() => open = false}>{mustReload ? 'Close' : 'Cancel'}</Button>
        <Button type="submit" disabled={busy || mustReload || !name.trim()} aria-busy={busy}>{target ? (busy ? 'Renaming…' : 'Rename library') : (busy ? 'Creating…' : 'Create library')}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

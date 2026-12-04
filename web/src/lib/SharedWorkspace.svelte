<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import FileIcon from '@lucide/svelte/icons/file';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { HttpError, type ApiClient } from './api';
  import { locationHash, type SharingDestination } from './browsing-context';
  import { DirectSharingApi, sharingTitle, type SharedRoot, type WriteGrant } from './direct-grants';
  import EntryOptions, { type EntryAction } from './EntryOptions.svelte';
  import FilePreview from './FilePreview.svelte';
  import RefreshButton from './RefreshButton.svelte';
  import type { Entry, FileEntry, Folder, SearchHit } from './listing';
  import { isTextPreviewName, previewUnavailable } from './preview';
  import type { TextEditState } from './text-edit';

  type SharedLocation = { folder: string; file?: string; grant?: string };
  let { client, destination, location, refreshRevision, retained, uploadsBlocked, folderChooserSupported, onnavigate, onupload, onrefresh }: {
    client: ApiClient;
    destination: SharingDestination;
    location: SharedLocation;
    refreshRevision: number;
    retained: boolean;
    uploadsBlocked: boolean;
    folderChooserSupported: boolean;
    onnavigate: (folder?: string, file?: string, grant?: string) => void;
    onupload: (files: File[], folder: Folder, grant: WriteGrant, directory: boolean) => void;
    onrefresh: () => void;
  } = $props();

  const sharing = $derived(new DirectSharingApi(client));
  let path = $state<Folder[]>([]);
  let roots = $state<SharedRoot[]>([]);
  let entries = $state<Entry[]>([]);
  let results = $state<SearchHit[]>([]);
  let file = $state<FileEntry | null>(null);
  let rowPreview = $state<{ entry: FileEntry; grant?: string } | null>(null);
  let previewTrigger: HTMLAnchorElement | null = null;
  let queryInput = $state('');
  let query = $state('');
  let next = $state<string | null>(null);
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let grant = $state<WriteGrant | null>(null);
  let fileInput = $state<HTMLInputElement>();
  let folderInput = $state<HTMLInputElement>();
  let request: AbortController | undefined;
  const editSession = new AbortController();
  let edit = $state<TextEditState>({ draft: null, operation: null, stale: false });
  const title = $derived(sharingTitle(destination));
  const folder = $derived(path.at(-1));
  const routedPreview = $derived(file && (isPdf(file) || canPreviewText(file)) ? file : null);
  const preview = $derived(rowPreview?.entry ?? routedPreview);
  const previewGrant = $derived(rowPreview ? rowPreview.grant : location.grant);

  function isPdf(entry: FileEntry): boolean {
    return entry.name.toLowerCase().endsWith('.pdf');
  }

  function canPreviewText(entry: FileEntry): boolean {
    return destination === 'shared' && isTextPreviewName(entry.name) && !previewUnavailable(entry);
  }

  let moveRequest: AbortController | undefined;
  onDestroy(() => { request?.abort(); moveRequest?.abort(); editSession.abort(); });

  $effect(() => {
    const target = location;
    const scope = destination;
    untrack(() => {
      path = []; roots = []; entries = []; results = []; file = null; query = ''; queryInput = ''; next = null; grant = null; notice = '';
      rowPreview = null; previewTrigger = null;
      if (!mutationBusy) closeChange();
      void load(target, null, scope);
    });
  });

  $effect(() => {
    const revision = refreshRevision;
    if (revision) untrack(() => { void load(); });
  });

  function updateGrant(id: string | undefined, response: Awaited<ReturnType<DirectSharingApi['path']>>): void {
    grant = id && response.permission === 'write' && response.permission_version
      ? { id, version: response.permission_version } : null;
  }

  async function load(target = location, cursor: string | null = null, scope = destination): Promise<void> {
    request?.abort();
    const controller = request = new AbortController();
    const { signal } = controller;
    const search = query;
    busy = true; error = '';
    if (!cursor) next = null;
    try {
      if (target.file) {
        const found = await sharing.file(target.file, signal, target.grant);
        if (!signal.aborted) { file = found.entry; path = found.location; }
      } else if (search) {
        const [current, response] = await Promise.all([
          target.folder ? sharing.path(target.folder, signal, target.grant) : null,
          sharing.search(scope, search, target.folder, cursor, signal, target.grant),
        ]);
        if (!signal.aborted) {
          if (current) {
            path = current.items;
            updateGrant(target.grant, current);
          }
          results = cursor ? [...results, ...response.items] : response.items;
          next = response.next_cursor;
        }
      } else if (target.folder) {
        const response = await Promise.all([
          cursor ? null : sharing.path(target.folder, signal, target.grant),
          sharing.children(target.folder, cursor, signal, target.grant),
        ]);
        if (!signal.aborted) {
          if (response[0]) {
            path = response[0].items;
            updateGrant(target.grant, response[0]);
          }
          entries = cursor ? [...entries, ...response[1].items] : response[1].items;
          next = response[1].next_cursor;
        }
      } else {
        const response = await sharing.incoming(scope, signal);
        if (!signal.aborted) roots = response.items;
      }
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof HttpError && (failure.status === 404 || failure.status === 401)) {
        path = []; roots = []; entries = []; results = []; file = null; next = null; grant = null;
        error = 'This share is unavailable.';
      } else if (cursor && failure instanceof HttpError && (failure.status === 400 || failure.status === 409)) {
        return load(target, null, scope);
      } else {
        grant = null;
        error = 'Could not load shared files. Try again.';
      }
    } finally { if (!signal.aborted) busy = false; }
  }

  function search(event: SubmitEvent): void {
    event.preventDefault();
    const value = queryInput.trim();
    if (!value || new TextEncoder().encode(value).length > 255 || /\p{Cc}/u.test(value)) return;
    onrefresh(); notice = ''; query = value; results = [];
    void load();
  }

  function link(folder?: string, file?: string, id = location.grant): string {
    return locationHash({ destination, folder: folder ?? '', file, grant: id, query: '', sort: 'name_asc' });
  }

  function plainActivation(event: MouseEvent): boolean {
    return !event.button && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
  }

  function follow(event: MouseEvent, folder?: string, file?: string, id = location.grant): void {
    if (!plainActivation(event)) return;
    event.preventDefault();
    onnavigate(folder, file, folder || file ? id : undefined);
  }

  function openTextPreview(event: MouseEvent & { currentTarget: HTMLAnchorElement }, entry: FileEntry, grant?: string): void {
    if (!plainActivation(event)) return;
    event.preventDefault();
    previewTrigger = event.currentTarget;
    rowPreview = { entry, grant };
  }

  async function closePreview(): Promise<void> {
    if (!rowPreview) {
      onnavigate(folder?.id, undefined, folder ? location.grant : undefined);
      return;
    }
    const trigger = previewTrigger;
    const target = location;
    rowPreview = null; previewTrigger = null;
    await tick();
    if (!retained && target === location) {
      (trigger?.isConnected ? trigger : document.getElementById('shared-title'))?.focus();
    }
  }

  function download(entry: FileEntry, selected: string | undefined): void {
    const anchor = document.createElement('a');
    anchor.href = sharing.content(entry.id, selected);
    anchor.download = entry.name;
    anchor.click();
  }

  function choose(event: Event & { currentTarget: HTMLInputElement }, directory: boolean): void {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (folder && grant && !writesBlocked) onupload(files, folder, grant, directory);
  }

  function refresh(): void {
    onrefresh();
    notice = '';
    void load();
  }

  type Change = { action: 'create' | 'rename' | 'move' | 'delete'; target: Entry; grant: WriteGrant };
  let change = $state<Change | null>(null);
  let mutationBusy = $state(false);
  const writesBlocked = $derived(retained || uploadsBlocked || mutationBusy);
  const writeControlsDisabled = $derived(busy || mutationBusy || uploadsBlocked);
  let mutationError = $state('');
  let needsCheck = $state(false);
  let name = $state('');
  let nameInput: HTMLInputElement | null = $state(null);
  let checkButton = $state<HTMLButtonElement | null>(null);
  let movePath = $state<Folder[]>([]);
  let moveFolders = $state<Folder[]>([]);
  let moveNext = $state<string | null>(null);
  let moveBusy = $state(false);
  let moveError = $state('');
  let restoreTrigger: HTMLElement | undefined;
  const moveDestination = $derived(movePath.at(-1));

  function begin(action: EntryAction | 'create', target: Entry, trigger: HTMLElement): void {
    if (action === 'download') { if (target.kind === 'file') download(target, location.grant); return; }
    if (!grant || writesBlocked || (action !== 'create' && action !== 'rename' && action !== 'move' && action !== 'delete')) return;
    onrefresh(); notice = '';
    change = { action, target, grant: { ...grant } };
    restoreTrigger = trigger;
    name = action === 'rename' ? target.name : '';
    mutationError = ''; needsCheck = false; movePath = []; moveFolders = []; moveNext = null; moveError = '';
    if (action === 'move' && path[0]) void loadMove([path[0]]);
  }

  function closeChange(): void {
    if (mutationBusy) return;
    change = null;
    moveRequest?.abort();
  }

  async function loadMove(folders: Folder[], cursor: string | null = null): Promise<void> {
    const pending = change;
    const target = folders.at(-1);
    if (!pending || !target) return;
    moveRequest?.abort();
    const controller = moveRequest = new AbortController();
    moveBusy = true; moveError = '';
    if (!cursor) { movePath = folders; moveFolders = []; moveNext = null; }
    try {
      const result = await sharing.children(target.id, cursor, controller.signal, pending.grant.id);
      if (controller.signal.aborted) return;
      const choices = result.items.filter((item): item is Folder => item.kind === 'folder' && item.id !== pending.target.id);
      moveFolders = cursor ? [...moveFolders, ...choices] : choices;
      moveNext = result.next_cursor;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (cursor && failure instanceof HttpError && (failure.status === 400 || failure.status === 409)) {
        return loadMove(folders);
      }
      moveError = 'Could not load destination folders.';
    } finally { if (!controller.signal.aborted) moveBusy = false; }
  }

  async function submitChange(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const pending = change;
    if (!pending || writesBlocked || needsCheck) return;
    const { action, target, grant: selected } = pending;
    const destination = moveDestination;
    const targetName = name.trim();
    mutationBusy = true; mutationError = '';
    let message = '';
    try {
      if (action === 'create') {
        await sharing.createFolder(selected, target.id, targetName);
        message = 'Folder created.';
      } else if (action === 'rename') {
        await sharing.rename(selected, target, targetName);
        message = 'Renamed.';
      } else if (action === 'move' && destination) {
        await sharing.move(selected, target, destination.id);
        message = `Moved to ${destination.name}.`;
      } else if (action === 'delete') {
        await sharing.trash(selected, target);
        message = 'Moved to the owner’s Trash.';
      }
    } catch (failure) {
      if (failure instanceof HttpError && failure.code === 'owner_action_required') {
        mutationError = 'The library owner must make this change.';
      } else if (failure instanceof HttpError && failure.status === 409) {
        mutationError = 'An item with this name already exists.';
      } else if (failure instanceof HttpError && (failure.status === 404 || failure.status === 412)) {
        needsCheck = true;
        mutationError = 'The item or your access changed. Refresh shared files before trying again.';
      } else if (failure instanceof HttpError && failure.status < 500) {
        mutationError = 'The change was refused. Check the name or destination.';
      } else {
        needsCheck = true;
        mutationError = 'The result is unconfirmed. Check shared files before trying again.';
      }
    } finally { mutationBusy = false; }
    if (message) {
      closeChange();
      if (location.grant === selected.id) { notice = message; await load(); }
    } else if (mutationError) {
      await tick();
      if (needsCheck) checkButton?.focus();
      else if (!document.activeElement || document.activeElement === document.body) nameInput?.focus();
    }
  }

  async function checkChange(): Promise<void> {
    const pending = change;
    if (!pending || mutationBusy) return;
    mutationBusy = true;
    const signal = editSession.signal;
    try {
      const selected = pending.grant.id;
      const target = pending.target;
      if (pending.action === 'create') {
        await sharing.children(target.id, null, signal, selected);
      } else if (target.kind === 'folder') {
        await sharing.path(target.id, signal, selected);
      } else {
        await sharing.file(target.id, signal, selected);
      }
      notice = 'Shared files checked.';
    } catch {
      notice = 'The item is unavailable. The outcome could not be confirmed.';
    } finally {
      mutationBusy = false;
      closeChange();
      await load();
    }
  }
</script>

{#snippet row(entry: Entry, detail = '', selected = location.grant, writable = false, containingFolder?: Folder)}
  {@const opensText = entry.kind === 'file' && canPreviewText(entry)}
  {@const downloads = destination === 'shared' && entry.kind === 'file' && entry.parent_id !== null && !opensText && !isPdf(entry)}
  <li class="flex min-h-11 items-center gap-3 px-3 py-1">
    <a class={['flex min-w-0 flex-1 items-center gap-3 rounded-sm [overflow-wrap:anywhere] hover:underline focus-visible:outline-2 focus-visible:outline-ring', downloads ? 'min-h-11' : 'min-h-9']}
      href={downloads ? sharing.content(entry.id, selected) : entry.kind === 'folder' ? link(entry.id, undefined, selected) : link(undefined, entry.id, selected)}
      download={downloads ? entry.name : undefined}
      aria-label={downloads ? `Download ${entry.name}${detail ? ` in ${detail}` : ''}` : undefined}
      onclick={(event) => {
        if (downloads) return;
        if (entry.kind === 'folder') follow(event, entry.id, undefined, selected);
        else if (opensText) openTextPreview(event, entry, selected);
        else follow(event, undefined, entry.id, selected);
      }}>
      {#if entry.kind === 'folder'}<FolderIcon class="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />{:else}<FileIcon class="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />{/if}
      <span><span class="font-medium">{entry.name}</span>{#if detail}<span class="block text-xs text-muted-foreground">{detail}</span>{/if}</span>
      {#if downloads}<span class="ml-auto shrink-0 text-xs text-muted-foreground">Download</span>{/if}
    </a>
    {#if containingFolder && selected}
      <a class="shrink-0 rounded-sm text-xs underline focus-visible:outline-2 focus-visible:outline-ring"
        aria-label={`Open containing folder for ${entry.name}`} href={link(containingFolder.id, undefined, selected)}
        onclick={(event) => follow(event, containingFolder?.id, undefined, selected)}>Open folder</a>
    {/if}
    {#if writable}
      <EntryOptions {entry} sharedWrite disabled={writeControlsDisabled} onaction={(action, trigger) => begin(action, entry, trigger)} />
    {:else if entry.kind === 'file' && !downloads}
      <Button variant="ghost" size="icon" class="size-11" aria-label={`Download ${entry.name}`} title={`Download ${entry.name}`} onclick={() => download(entry, selected)}><DownloadIcon /></Button>
    {/if}
  </li>
{/snippet}

<section class="files-content grid gap-4" aria-labelledby="shared-title" aria-busy={busy} inert={retained}>
  <div>
    {#if location.folder || location.file}
      <nav class="breadcrumb flex-wrap" aria-label="Shared folder path">
        <a href={link()} onclick={follow}>{title}</a>
        {#each (file ? path : path.slice(0, -1)) as part (part.id)}
          <span aria-hidden="true">/</span><a href={link(part.id)} onclick={(event) => follow(event, part.id)}>{part.name}</a>
        {/each}
      </nav>
    {/if}
    <div class="flex items-center justify-between gap-3">
      <h1 id="shared-title" tabindex="-1" class="min-w-0 [overflow-wrap:anywhere]">{file?.name ?? folder?.name ?? title}</h1>
      <RefreshButton label="Refresh shared files" busyLabel="Refreshing shared files…" keepFocus {busy} onclick={refresh} />
    </div>
  </div>
  {#if !location.file}
    <form class="flex flex-wrap items-center gap-2" onsubmit={search}>
      <Input class="min-w-0 flex-1 sm:max-w-72" aria-label="Search shared files" type="search" placeholder={location.folder ? 'Search this folder' : 'Search shared files'} bind:value={queryInput} maxlength={255} />
      <Button type="submit" variant="outline" disabled={!queryInput.trim() || busy}>Search</Button>
      {#if query}<Button type="button" variant="ghost" onclick={() => { query = ''; queryInput = ''; results = []; refresh(); }}>Clear search</Button>{/if}
    </form>
  {/if}
  {#if folder && grant && !location.file && !query}
    <div class="flex flex-wrap items-center gap-2" aria-label="Shared file actions" role="group">
      <Button variant="outline" disabled={writeControlsDisabled} onclick={(event) => folder && begin('create', folder, event.currentTarget)}><PlusIcon />New folder</Button>
      <input class="sr-only" type="file" multiple tabindex={-1} aria-label="Choose shared files to upload" bind:this={fileInput} disabled={writeControlsDisabled} onchange={(event) => choose(event, false)} />
      <Button id="shared-choose-file" variant="outline" disabled={writeControlsDisabled} onclick={() => { if (!writesBlocked) fileInput?.click(); }}>Choose files</Button>
      {#if folderChooserSupported}
        <input class="sr-only" type="file" webkitdirectory multiple tabindex={-1} aria-label="Choose a shared folder to upload" bind:this={folderInput} disabled={writeControlsDisabled} onchange={(event) => choose(event, true)} />
        <Button variant="outline" disabled={writeControlsDisabled} onclick={() => { if (!writesBlocked) folderInput?.click(); }}>Choose folder</Button>
      {/if}
    </div>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if busy}<p role="status">Loading shared files…</p>{/if}
  {#if file && !routedPreview}<Button variant="outline" class="justify-self-start" onclick={() => file && download(file, location.grant)}><DownloadIcon />Download file</Button>{/if}
  {#if !location.file && !error}
    {#if query && results.length}
      <ul class="divide-y rounded-lg border" aria-label="Shared search results">
        {#each results as hit (hit.entry.id)}
          {@render row(hit.entry, hit.location.map(part => part.name).join(' / '), location.grant, false, grant ? hit.location.at(-1) : undefined)}
        {/each}
      </ul>
    {:else if !query && location.folder && entries.length}
      <ul class="divide-y rounded-lg border" aria-label="Files in shared folder">
        {#each entries as entry (entry.id)}{@render row(entry, '', location.grant, !!grant)}{/each}
      </ul>
    {:else if !query && !location.folder && roots.length}
      <ul class="divide-y rounded-lg border" aria-label={destination === 'published' ? 'Public libraries' : 'Items shared with me'}>
        {#each roots as root (root.entry.id)}{@render row(root.entry, `Shared by ${root.owner} · ${root.permission === 'write' ? 'Write' : 'Read only'}`, root.grant_id)}{/each}
      </ul>
    {:else if !busy}
      <p>{query ? 'No matching files or folders.' : location.folder ? 'This folder is empty.' : destination === 'published' ? 'No libraries are public.' : 'No files or folders have been shared with you.'}</p>
    {/if}
  {/if}
  {#if next && !error}<Button variant="outline" class="justify-self-start" disabled={busy} onclick={() => { onrefresh(); notice = ''; void load(location, next); }}>Load more</Button>{/if}
</section>

<FilePreview entry={preview} url={preview ? sharing.content(preview.id, previewGrant) : ''} {client} readOnly inert={retained} bind:edit editSignal={editSession.signal}
  onclose={closePreview} ondownload={() => preview && download(preview, previewGrant)} onresume={() => {}} onsaved={() => {}} />

<Dialog.Root open={!!change} onOpenChange={(open) => { if (!open && !retained) closeChange(); }}>
  {#if change}
    <Dialog.Content class="max-h-[85dvh] overflow-y-auto" inert={retained}
      showCloseButton={!mutationBusy} escapeKeydownBehavior={mutationBusy || retained ? 'ignore' : 'close'}
      interactOutsideBehavior={mutationBusy || retained ? 'ignore' : 'close'}
      onOpenAutoFocus={(event) => { if (nameInput) { event.preventDefault(); nameInput.focus(); nameInput.select(); } }}
      onCloseAutoFocus={async (event) => {
        event.preventDefault();
        const trigger = restoreTrigger; restoreTrigger = undefined;
        await tick();
        if (retained) return;
        const focus = trigger?.isConnected && !trigger.matches(':disabled') ? trigger : document.getElementById('shared-title');
        focus?.focus();
      }}>
      <Dialog.Header>
        <Dialog.Title class="[overflow-wrap:anywhere]">
          {change.action === 'create' ? 'Create folder' : change.action === 'rename' ? `Rename ${change.target.name}` : change.action === 'move' ? `Move ${change.target.name}` : `Move ${change.target.name} to Trash?`}
        </Dialog.Title>
        <Dialog.Description>
          {change.action === 'create' ? `Add a folder to ${change.target.name}.` : change.action === 'rename' ? 'Enter a new name.' : change.action === 'move' ? 'Choose a folder in this library.' : 'Only the library owner can restore it.'}
        </Dialog.Description>
      </Dialog.Header>
      <form class="grid gap-4" onsubmit={submitChange} aria-busy={mutationBusy}>
        {#if change.action === 'create' || change.action === 'rename'}
          <div class="grid gap-2">
            <Label for="shared-item-name">{change.action === 'create' ? 'Folder name' : 'New name'}</Label>
            <Input id="shared-item-name" bind:ref={nameInput} bind:value={name} maxlength={255} required
              readonly={mutationBusy} disabled={needsCheck} aria-invalid={!!mutationError && !needsCheck}
              aria-describedby={mutationError ? 'shared-change-error' : undefined} />
          </div>
        {:else if change.action === 'move'}
          <nav class="breadcrumb flex-wrap" aria-label="Move destination path">
            {#each movePath as part, index (part.id)}
              {#if index > 0}<span aria-hidden="true">/</span>{/if}
              {#if index === movePath.length - 1}
                <span aria-current="location">{part.name}</span>
              {:else}
                <Button type="button" variant="link" class="p-0" disabled={mutationBusy || needsCheck} onclick={() => loadMove(movePath.slice(0, index + 1))}>{part.name}</Button>
              {/if}
            {/each}
          </nav>
          <div role="group" aria-label="Destination folders" class="grid gap-1 rounded-lg border p-2" aria-busy={moveBusy}>
            {#each moveFolders as part (part.id)}
              <Button type="button" variant="ghost" class="h-auto min-h-9 justify-start whitespace-normal text-left [overflow-wrap:anywhere]" disabled={moveBusy || mutationBusy || needsCheck} onclick={() => loadMove([...movePath, part])}><FolderIcon />{part.name}</Button>
            {/each}
            {#if moveBusy}<p role="status">Loading destinations…</p>
            {:else if moveError}<p role="alert">{moveError}</p><Button type="button" variant="outline" onclick={() => loadMove(movePath)}>Try again</Button>
            {:else if !moveFolders.length && !moveNext}<p class="text-muted-foreground">No folders here.</p>{/if}
            {#if moveNext}<Button type="button" variant="outline" disabled={moveBusy || mutationBusy || needsCheck} onclick={() => loadMove(movePath, moveNext)}>More destination folders</Button>{/if}
          </div>
        {/if}
        {#if mutationError}<p id="shared-change-error" role="alert">{mutationError}</p>{/if}
        <Dialog.Footer>
          <Button type="button" variant="outline" disabled={mutationBusy} onclick={closeChange}>Cancel</Button>
          {#if needsCheck}
            <Button type="button" bind:ref={checkButton} disabled={mutationBusy} onclick={checkChange}>Check shared files</Button>
          {:else}
            <Button type="submit" variant={change.action === 'delete' ? 'destructive' : 'default'}
              aria-busy={mutationBusy}
              disabled={mutationBusy || (change.action === 'move' ? moveBusy || !!moveError || !moveDestination || moveDestination.id === change.target.parent_id : change.action !== 'delete' && !name.trim())}>
              {mutationBusy ? 'Saving…' : change.action === 'create' ? 'Create folder' : change.action === 'rename' ? 'Rename' : change.action === 'move' ? 'Move here' : 'Move to Trash'}
            </Button>
          {/if}
        </Dialog.Footer>
      </form>
    </Dialog.Content>
  {/if}
</Dialog.Root>

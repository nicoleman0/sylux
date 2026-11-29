<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { HttpError, type ApiClient } from './api';
  import { DirectSharingApi, type DirectGrant, type GrantPermission, type GrantSettings } from './direct-grants';
  import type { Folder } from './listing';

  let { client, folder, busy = $bindable(''), onclose }: {
    client: ApiClient; folder: Folder; busy?: string; onclose: () => void;
  } = $props();
  const sharing = $derived(new DirectSharingApi(client));
  let grants = $state<DirectGrant[]>([]);
  let handle = $state('');
  let selected = $state('');
  let permission = $state<GrantPermission>('read');
  let publicLinkWrites = $state(false);
  let lookup = $state<{ query: string; items: string[] } | 'pending' | 'failed' | null>(null);
  let lookupAttempt = $state(0);
  let accountInput = $state<HTMLInputElement | null>(null);
  let error = $state('');
  let notice = $state('');
  let loaded = $state(false);
  let publicationId = $state<string | null>(null);
  let confirmingPublication = $state(false);
  const controller = new AbortController();

  onMount(() => {
    void load();
    return () => controller.abort();
  });

  $effect(() => {
    const query = handle.trim();
    const folderId = folder.id;
    const api = sharing;
    if (!query || selected || !loaded || busy || confirmingPublication) {
      lookup = null;
      return;
    }
    return lookupAccounts(api, folderId, query, lookupAttempt);
  });

  function lookupAccounts(api: DirectSharingApi, folderId: string, query: string, attempt: number): () => void {
    const request = new AbortController();
    lookup = 'pending';
    const timer = setTimeout(async () => {
      try {
        const { items } = await api.recipients(folderId, query, request.signal);
        if (!request.signal.aborted) lookup = { query, items };
      } catch {
        if (!request.signal.aborted) lookup = 'failed';
      }
    }, attempt ? 0 : 200);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }

  function editAccount(event: Event & { currentTarget: HTMLInputElement }): void {
    if (handle === event.currentTarget.value) return;
    handle = event.currentTarget.value;
    selected = ''; lookupAttempt = 0; lookup = null; error = ''; notice = '';
  }

  function selectAccount(account: string): void {
    if (busy || lookup === null || typeof lookup === 'string' ||
        lookup.query !== handle.trim() || !lookup.items.includes(account)) return;
    selected = handle = account;
    lookup = null; error = '';
    accountInput?.focus();
  }

  async function load(): Promise<void> {
    busy = 'load'; error = ''; notice = '';
    try {
      const response = await sharing.grants(folder.id, controller.signal);
      if (!controller.signal.aborted) {
        grants = response.items;
        publicationId = response.publication_id;
        loaded = true;
      }
    } catch {
      if (!controller.signal.aborted) { loaded = false; error = 'Could not load access. Try again.'; }
    } finally { busy = ''; }
  }

  async function add(): Promise<void> {
    if (busy || !loaded || !selected || handle !== selected) return;
    const target = selected;
    const requestedPermission = folder.parent_id === null ? permission : 'read';
    const requested: GrantSettings = {
      permission: requestedPermission,
      allow_public_link_writes: requestedPermission === 'write' && publicLinkWrites,
    };
    busy = 'add'; error = ''; notice = '';
    try {
      const saved = await sharing.grant(folder.id, target, controller.signal, requested.permission === 'write' ? requested : undefined);
      if (controller.signal.aborted) return;
      grants = [...grants.filter(grant => grant.id !== saved.id), saved].sort((a, b) => a.handle.localeCompare(b.handle));
      handle = ''; selected = ''; permission = 'read'; publicLinkWrites = false;
      notice = saved.permission && !settingsMatch(saved, requested)
        ? `${saved.handle} already has ${accessDescription(saved)}.`
        : `Shared with ${saved.handle}.`;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof HttpError && failure.status === 404) {
        selected = '';
        error = 'Could not share. The account or folder may no longer be available.';
      } else {
        selected = ''; loaded = false; error = 'Could not confirm the share. Refresh access before trying again.';
      }
    } finally { busy = ''; }
    await tick();
    if (!controller.signal.aborted && document.activeElement === document.body) {
      if (loaded) accountInput?.focus();
      else document.getElementById('direct-share-refresh')?.focus();
    }
  }

  function settingsMatch(actual: DirectGrant | undefined, requested: GrantSettings): boolean {
    return !!actual && actual.permission === requested.permission
      && (actual.allow_public_link_writes === true) === requested.allow_public_link_writes;
  }

  function accessDescription(settings: GrantSettings): string {
    if (settings.permission === 'read') return 'read-only access';
    return settings.allow_public_link_writes ? 'write access with contributions to public-linked folders' : 'write access without contributions to public-linked folders';
  }

  async function changeAccess(grant: DirectGrant, control: 'permission' | 'linked'): Promise<void> {
    if (busy || !loaded || folder.parent_id !== null) return;
    const requested: GrantSettings = control === 'linked'
      ? { permission: 'write', allow_public_link_writes: !grant.allow_public_link_writes }
      : { permission: grant.permission === 'write' ? 'read' : 'write', allow_public_link_writes: false };
    busy = `${control}-${grant.id}`; error = ''; notice = '';
    const label = control === 'permission'
      ? `${grant.handle} now has ${requested.permission === 'write' ? 'write' : 'read-only'} access.`
      : `Contributions to public-linked folders ${requested.allow_public_link_writes ? 'allowed' : 'blocked'} for ${grant.handle}.`;
    try {
      const saved = await sharing.setPermission(grant.id, requested, grant.permission_version, controller.signal);
      if (controller.signal.aborted) return;
      grants = grants.map(item => item.id === saved.id ? saved : item);
      if (settingsMatch(saved, requested)) notice = label;
      else error = `Access differs from your request. ${saved.handle} has ${accessDescription(saved)}.`;
    } catch {
      if (controller.signal.aborted) return;
      try {
        const latest = await sharing.grants(folder.id, controller.signal);
        if (controller.signal.aborted) return;
        grants = latest.items; publicationId = latest.publication_id;
        if (settingsMatch(grants.find(item => item.id === grant.id), requested)) notice = label;
        else error = 'Access changed or the request did not complete. Review the current access.';
      } catch {
        if (controller.signal.aborted) return;
        loaded = false; error = 'Could not confirm the permission. Refresh access before trying again.';
      }
    } finally { busy = ''; }
    if (!controller.signal.aborted && (!loaded || !grants.some(item => item.id === grant.id))) {
      await tick();
      if (document.activeElement === document.body) {
        document.getElementById(loaded ? 'direct-share-handle' : 'direct-share-refresh')?.focus();
      }
    }
  }

  async function revoke(grant: DirectGrant): Promise<void> {
    if (busy || !loaded) return;
    const trigger = document.activeElement;
    const restoreFocus = trigger?.getAttribute('aria-label') === `Revoke access for ${grant.handle}`;
    busy = grant.id; error = ''; notice = '';
    try {
      await sharing.revoke(grant.id, controller.signal);
      if (controller.signal.aborted) return;
      grants = grants.filter(item => item.id !== grant.id);
      notice = `Revoked access for ${grant.handle}.`;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!(failure instanceof HttpError) || failure.status === 404 || failure.status >= 500) {
        try {
          const response = await sharing.grants(folder.id, controller.signal);
          if (controller.signal.aborted) return;
          grants = response.items;
          publicationId = response.publication_id;
          notice = grants.some(item => item.handle === grant.handle)
            ? `${grant.handle} still has direct access to this folder.`
            : `${grant.handle} has no direct access to this folder.`;
        } catch {
          if (controller.signal.aborted) return;
          loaded = false;
        }
      } else {
        loaded = false;
      }
      if (!loaded) error = 'Could not confirm revocation. Refresh access before trying again.';
    } finally { busy = ''; }
    if (restoreFocus) {
      await tick();
      if (!controller.signal.aborted && (document.activeElement === document.body || document.activeElement === trigger)) {
        const retry = loaded ? grants.find(item => item.id === grant.id) : undefined;
        if (retry && trigger instanceof HTMLElement) trigger.focus();
        else document.getElementById(loaded ? 'direct-share-handle' : 'direct-share-refresh')?.focus();
      }
    }
  }

  async function reviewPublication(): Promise<void> {
    if (busy || !loaded) return;
    error = ''; notice = '';
    confirmingPublication = true;
    await tick();
    document.getElementById('cancel-publication')?.focus();
  }

  async function cancelPublication(): Promise<void> {
    confirmingPublication = false;
    await focusAccessAction();
  }

  async function focusAccessAction(): Promise<void> {
    await tick();
    if (!controller.signal.aborted) {
      const target = !loaded ? 'direct-share-refresh' : folder.parent_id === null ? 'review-publication' : 'direct-share-handle';
      document.getElementById(target)?.focus();
    }
  }

  async function changePublication(): Promise<void> {
    if (!confirmingPublication || busy || !loaded) return;
    busy = 'publication';
    const wasPublished = publicationId;
    try {
      if (wasPublished) {
        await sharing.withdraw(wasPublished, controller.signal);
        publicationId = null;
        notice = 'Publication withdrawn.';
      } else {
        const result = await sharing.publish(folder.id, controller.signal);
        publicationId = result.id;
        notice = 'Library published.';
      }
    } catch {
      if (!controller.signal.aborted) {
        loaded = false;
        error = 'Could not confirm the change. Refresh access before trying again.';
      }
    } finally {
      confirmingPublication = false;
      busy = '';
    }
    await focusAccessAction();
  }
</script>

<Dialog.Root open onOpenChange={(open) => { if (!open && !busy) onclose(); }}>
  <Dialog.Content class="max-h-[85dvh] overflow-y-auto" aria-busy={!!busy} showCloseButton={!busy && !confirmingPublication}
    escapeKeydownBehavior={busy ? 'ignore' : 'close'} interactOutsideBehavior={busy || confirmingPublication ? 'ignore' : 'close'}
    onEscapeKeydown={(event) => {
      if (confirmingPublication && !busy) {
        event.preventDefault();
        void cancelPublication();
      }
    }}
    onCloseAutoFocus={(event) => event.preventDefault()}>
    <Dialog.Header>
      <Dialog.Title class="[overflow-wrap:anywhere]">
        {confirmingPublication ? publicationId ? `Withdraw publication of ${folder.name}?` : `Publish ${folder.name}?` : `Share ${folder.name}`}
      </Dialog.Title>
      <Dialog.Description>
        {#if confirmingPublication}
          {#if publicationId}
            This library will disappear from Shared with all. Any separate direct shares stay in place.
          {:else}
            Everyone signed in now or in the future can browse, search, preview PDFs and download individual files in this library, including files added later. WebDAV cannot upload files, create folders or move new content into this published library.
          {/if}
        {:else}
          {#if folder.parent_id === null}
            Write access lets recipients add, replace, rename, move and send items to your Trash.
          {:else}
            Accounts you add can browse, search and download files in this folder.
          {/if}
        {/if}
      </Dialog.Description>
    </Dialog.Header>
    {#if confirmingPublication}
      <Dialog.Footer>
        <Button id="cancel-publication" variant="outline" disabled={!!busy} onclick={cancelPublication}>Cancel</Button>
        <Button aria-disabled={!!busy} aria-busy={busy === 'publication'} onclick={changePublication}>
          {publicationId ? (busy ? 'Withdrawing…' : 'Withdraw publication') : (busy ? 'Publishing…' : 'Publish library')}
        </Button>
      </Dialog.Footer>
    {:else if loaded}
      {#if folder.parent_id === null}
        <section class="grid gap-2 border-b pb-4" aria-labelledby="library-publication-heading">
          <h2 id="library-publication-heading" class="font-medium">Shared with all</h2>
          <p class="text-muted-foreground">{publicationId ? 'Read-only access for everyone signed in.' : 'This library is unpublished.'}</p>
          <Button id="review-publication" variant="outline" class="justify-self-start" disabled={!!busy} onclick={reviewPublication}>
            {publicationId ? 'Withdraw publication…' : 'Publish library…'}
          </Button>
        </section>
      {/if}
      <div class="grid gap-2">
        <Label for="direct-share-handle">Account name</Label>
        <Input id="direct-share-handle" bind:ref={accountInput} value={handle} oninput={editAccount}
          maxlength={64} autocomplete="off" disabled={!!busy} />
        {#if handle.trim()}<p class="text-sm text-muted-foreground empty:absolute [overflow-wrap:anywhere]" role="status">
          {#if lookup === 'pending'}Looking up accounts…
          {:else if lookup === 'failed'}Could not look up accounts.
          {:else if lookup && lookup.items.length === 0}No matching accounts.
          {:else if lookup}{lookup.items.length} {lookup.items.length === 1 ? 'account shown' : 'accounts shown'}.
          {:else if selected}Selected {selected}.
          {/if}
        </p>{/if}
        {#if lookup === 'failed'}
          <Button variant="outline" class="justify-self-start" onclick={() => { accountInput?.focus(); lookupAttempt++; }}>Retry lookup</Button>
        {:else if lookup && lookup !== 'pending' && lookup.items.length}
          <ul aria-label="Matching accounts" class="max-h-32 divide-y overflow-auto rounded-md border">
            {#each lookup.items as account (account)}
              <li>
                <Button variant="ghost" class="min-h-11 w-full justify-start whitespace-normal text-left focus-visible:-outline-offset-2 [overflow-wrap:anywhere]"
                  onclick={() => selectAccount(account)}>{account}</Button>
              </li>
            {/each}
          </ul>
        {/if}
        {#if folder.parent_id === null && (permission === 'write' || grants.some(item => item.permission === 'write'))}
          <p id="direct-share-linked-help" class="text-sm text-muted-foreground">Anyone with an existing public link to a folder can see the files and folders this person adds or moves there, and files they replace there.</p>
        {/if}
        <div class="flex flex-wrap items-end gap-2">
          {#if folder.parent_id === null}
            <div class="grid gap-1">
              <Label for="direct-share-permission">Permission</Label>
              <select id="direct-share-permission" class="h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring" bind:value={permission} onchange={(event) => { if (event.currentTarget.value === 'read') publicLinkWrites = false; }} disabled={!!busy}>
                <option value="read">Read only</option>
                <option value="write">Write</option>
              </select>
            </div>
            {#if permission === 'write'}
              <label class="flex min-h-9 items-center gap-2 text-sm">
                <input type="checkbox" bind:checked={publicLinkWrites} disabled={!!busy} aria-describedby="direct-share-linked-help" />
                Allow contributions to public-linked folders
              </label>
            {/if}
          {/if}
          <Button disabled={!!busy || !selected} aria-busy={busy === 'add'} onclick={add}>
            {busy === 'add' ? 'Sharing…' : 'Share'}
          </Button>
        </div>
      </div>
      {#if grants.length}
        <ul aria-label="Accounts with direct access" class="max-h-48 divide-y overflow-auto">
          {#each grants as item (item.id)}
            <li class="flex min-h-11 items-center justify-between gap-3 py-1">
              <span class="min-w-0 [overflow-wrap:anywhere]">{item.handle}<span class="block text-xs text-muted-foreground">{item.permission === 'write' ? 'Write' : 'Read only'}</span></span>
              <div class="flex flex-wrap justify-end gap-1">
                {#if folder.parent_id === null && item.permission_version}
                  {@const action = busy === `permission-${item.id}` ? 'Saving…' : item.permission === 'write' ? 'Make read-only' : 'Allow write'}
                  <Button variant="outline" size="sm" aria-disabled={!!busy} aria-busy={busy === `permission-${item.id}`} aria-label={`${action} for ${item.handle}`} onclick={() => changeAccess(item, 'permission')}>
                    {action}
                  </Button>
                {/if}
                {#if folder.parent_id === null && item.permission === 'write' && item.permission_version}
                  {@const action = busy === `linked-${item.id}` ? 'Saving…' : item.allow_public_link_writes ? 'Block contributions to public-linked folders' : 'Allow contributions to public-linked folders'}
                  <Button variant="outline" size="sm" class="h-auto min-h-9 whitespace-normal" aria-disabled={!!busy}
                    aria-busy={busy === `linked-${item.id}`} aria-label={`${action} for ${item.handle}`}
                    aria-describedby="direct-share-linked-help" onclick={() => changeAccess(item, 'linked')}>{action}</Button>
                {/if}
                <Button variant="ghost" size="sm" aria-disabled={!!busy} aria-busy={busy === item.id} aria-label={`Revoke access for ${item.handle}`} onclick={() => revoke(item)}>{busy === item.id ? 'Revoking…' : 'Revoke'}</Button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if busy === 'load'}
      <p role="status">Loading access…</p>
    {/if}
    {#if !confirmingPublication}
      {#if error}<p role="alert">{error}</p>{/if}
      {#if notice}<p role="status" class="[overflow-wrap:anywhere]">{notice}</p>{/if}
      <Dialog.Footer>
        {#if !loaded && error}<Button id="direct-share-refresh" variant="outline" disabled={!!busy} onclick={async () => { await load(); await focusAccessAction(); }}>Refresh access</Button>{/if}
        <Button variant="outline" disabled={!!busy} onclick={onclose}>Close</Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

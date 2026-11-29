<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { Combobox } from 'bits-ui';
  import X from '@lucide/svelte/icons/x';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { HttpError, type ApiClient } from './api';
  import { DirectSharingApi, type DirectGrant } from './direct-grants';
  import type { Folder } from './listing';

  let { client, folder, busy = $bindable(''), onclose }: {
    client: ApiClient; folder: Folder; busy?: string; onclose: () => void;
  } = $props();
  const sharing = $derived(new DirectSharingApi(client));
  let grants = $state<DirectGrant[]>([]);
  let handle = $state('');
  let selected = $state<string[]>([]);
  const outcomeMessages = {
    retry: 'Share failed. Try again.',
    unavailable: 'Share failed. Account or folder unavailable.',
    uncertain: 'Share unconfirmed',
    'not-observed': 'No direct access when checked. You can retry.',
  };
  const outcomes = new SvelteMap<string, keyof typeof outcomeMessages>();
  let pickerOpen = $state(false);
  let selectionAnnouncement = $state('');
  let lookup = $state<{ query: string; items: string[] } | 'pending' | 'failed' | null>(null);
  const matches = $derived(lookup && typeof lookup !== 'string' && lookup.query === handle.trim()
    ? [...new Set(lookup.items)].filter(account => !selected.includes(account) && !grants.some(grant => grant.handle === account))
    : []);
  const showMatches = $derived(pickerOpen && !busy && matches.length > 0);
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
    if (!query || !loaded || busy || confirmingPublication) {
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
    lookupAttempt = 0;
    lookup = null;
    pickerOpen = true;
  }

  async function selectAccount(values: string[]): Promise<void> {
    const account = values.at(-1);
    if (busy || !account || !matches.includes(account)) return;
    selected = [...selected, account];
    selectionAnnouncement = `Selected ${account}.`;
    lookup = null;
    lookupAttempt = 0;
    pickerOpen = false;
    // Bits UI writes the selected label after invoking onValueChange.
    await tick();
    handle = '';
  }

  async function removeAccount(account: string): Promise<void> {
    selected = selected.filter(item => item !== account);
    outcomes.delete(account);
    selectionAnnouncement = `Removed ${account}.`;
    await tick();
    accountInput?.focus();
  }

  async function load(): Promise<void> {
    busy = 'load'; error = ''; notice = '';
    try {
      const response = await sharing.grants(folder.id, controller.signal);
      if (!controller.signal.aborted) {
        grants = response.items;
        publicationId = response.publication_id;
        const observed = new Set(grants.map(grant => grant.handle));
        const confirmed = selected.filter(account => outcomes.get(account) === 'uncertain' && observed.has(account));
        selected = selected.filter(account => !observed.has(account));
        for (const account of outcomes.keys()) {
          if (observed.has(account)) outcomes.delete(account);
          else if (outcomes.get(account) === 'uncertain') outcomes.set(account, 'not-observed');
        }
        if (confirmed.length) notice = `Direct access confirmed for ${confirmed.length} ${confirmed.length === 1 ? 'account' : 'accounts'}.`;
        loaded = true;
      }
    } catch {
      if (!controller.signal.aborted) { loaded = false; error = 'Could not load access. Try again.'; }
    } finally { busy = ''; }
  }

  async function add(): Promise<void> {
    if (busy || !loaded || !selected.length) return;
    const targets = [...selected];
    const trigger = document.activeElement;
    busy = 'add'; error = ''; notice = '';
    pickerOpen = false;
    selectionAnnouncement = '';
    let shared = 0;
    try {
      for (const target of targets) {
        try {
          const saved = await sharing.grant(folder.id, target, controller.signal);
          if (controller.signal.aborted) return;
          grants = [...grants.filter(grant => grant.id !== saved.id), saved].sort((a, b) => a.handle.localeCompare(b.handle));
          selected = selected.filter(account => account !== target);
          outcomes.delete(target);
          shared++;
        } catch (failure) {
          if (controller.signal.aborted) return;
          if (failure instanceof HttpError && [401, 403, 404].includes(failure.status)) {
            outcomes.set(target, failure.status === 404 ? 'unavailable' : 'retry');
          } else {
            outcomes.set(target, 'uncertain');
          }
        }
      }
      if (shared) notice = `Shared with ${shared} ${shared === 1 ? 'account' : 'accounts'}.`;
      if (targets.some(target => outcomes.get(target) === 'uncertain')) {
        loaded = false;
        error = 'Could not confirm some shares. Refresh access before trying again.';
      }
    } finally { busy = ''; }
    await tick();
    if (!controller.signal.aborted && (document.activeElement === document.body || document.activeElement === trigger)) {
      if (loaded) accountInput?.focus();
      else document.getElementById('direct-share-refresh')?.focus();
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
          Accounts you add can browse, search and download files in this {folder.parent_id === null ? 'library' : 'folder'}. They cannot change anything.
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
          {#if publicationId}<p class="text-muted-foreground">Read-only access for everyone signed in.</p>{/if}
          <Button id="review-publication" variant="outline" class="justify-self-start" disabled={!!busy} onclick={reviewPublication}>
            {publicationId ? 'Withdraw publication…' : 'Publish library…'}
          </Button>
        </section>
      {/if}
      <div class="grid gap-2">
        <Label for="direct-share-handle">Account name</Label>
        <Combobox.Root type="multiple" value={selected} onValueChange={selectAccount}
          inputValue={handle} open={showMatches} onOpenChange={(open) => { pickerOpen = open; }} disabled={!!busy}>
          <Combobox.Input id="direct-share-handle" bind:ref={accountInput} oninput={editAccount} onblur={() => { pickerOpen = false; }}
            maxlength={64} autocomplete="off" aria-controls={showMatches ? 'direct-share-matches' : undefined}>
            {#snippet child({ props })}
              <Input {...props} />
            {/snippet}
          </Combobox.Input>
          <Combobox.ContentStatic id="direct-share-matches" aria-label="Matching accounts"
            class="max-h-32 overflow-auto rounded-md border bg-popover text-popover-foreground">
            {#each matches as account (account)}
              <Combobox.Item value={account}
                class="flex min-h-11 cursor-pointer items-center px-2.5 data-highlighted:bg-accent data-highlighted:text-accent-foreground [overflow-wrap:anywhere]">
                <span class="min-w-0">{account}</span>
              </Combobox.Item>
            {/each}
          </Combobox.ContentStatic>
        </Combobox.Root>
        <span class="sr-only" aria-live="polite">{selectionAnnouncement}</span>
        {#if lookup === 'pending'}
          <p class="text-sm text-muted-foreground" role="status">Looking up accounts…</p>
        {:else if lookup === 'failed'}
          <p class="text-sm text-destructive" role="status">Could not look up accounts.</p>
          <Button variant="outline" class="justify-self-start" onclick={() => { accountInput?.focus(); pickerOpen = true; lookupAttempt++; }}>Retry lookup</Button>
        {:else if lookup && !matches.length}
          <p class="text-sm text-muted-foreground" role="status">
            {lookup.items.length ? 'No new accounts in these results. Try a more specific search.' : 'No matching accounts.'}
          </p>
        {/if}
        {#if selected.length}
          <ul aria-label="Selected accounts" class="flex flex-wrap gap-2">
            {#each selected as account (account)}
              {@const outcome = outcomes.get(account)}
              <li class="flex min-w-0 max-w-full items-center gap-1 rounded-md bg-secondary pl-2.5 text-secondary-foreground">
                <span class="min-w-0 [overflow-wrap:anywhere]">
                  {account}
                  {#if outcome}
                    <span class="block text-xs {outcome === 'not-observed' ? 'text-muted-foreground' : 'text-destructive'}" role="status">
                      {outcomeMessages[outcome]}
                    </span>
                  {/if}
                </span>
                <Button variant="ghost" size="icon" class="pointer-coarse:min-w-[var(--control-height-touch)]"
                  aria-label={`Remove ${account}`} disabled={!!busy} onclick={() => removeAccount(account)}>
                  <X aria-hidden="true" />
                </Button>
              </li>
            {/each}
          </ul>
        {/if}
        <Button class="justify-self-start" disabled={!selected.length && busy !== 'add'}
          aria-disabled={!!busy || !selected.length} aria-busy={busy === 'add'} onclick={add}>
          {busy === 'add' ? 'Sharing…' : 'Share'}
        </Button>
      </div>
      {#if grants.length}
        <ul aria-label="Accounts with direct access" class="-mx-1.5 max-h-48 divide-y overflow-auto px-1.5">
          {#each grants as item (item.id)}
            <li class="flex min-h-11 items-center justify-between gap-3 py-1">
              <span class="min-w-0 [overflow-wrap:anywhere]">{item.handle}<span class="block text-xs text-muted-foreground">Read only</span></span>
              <Button variant="destructive" size="sm" aria-disabled={!!busy} aria-busy={busy === item.id} aria-label={`Revoke access for ${item.handle}`} onclick={() => revoke(item)}>{busy === item.id ? 'Revoking…' : 'Revoke'}</Button>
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
      {#if !loaded && selected.length}
        {@const attempted = selected.flatMap(account => {
          const outcome = outcomes.get(account);
          return outcome ? [{ account, outcome }] : [];
        })}
        {@const unsubmitted = selected.filter(account => !outcomes.has(account))}
        {#if attempted.length}
          <div class="grid gap-1">
            <h2 id="unresolved-shares" class="font-medium">Unresolved shares</h2>
            <ul aria-labelledby="unresolved-shares" class="grid gap-1 [overflow-wrap:anywhere]">
              {#each attempted as { account, outcome } (account)}
                <li>
                  {account}
                  <span class="block text-xs text-muted-foreground">{outcomeMessages[outcome]}</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
        {#if unsubmitted.length}
          <div class="grid gap-1">
            <h2 id="unsubmitted-share-accounts" class="font-medium">Unsubmitted selections</h2>
            <ul aria-labelledby="unsubmitted-share-accounts" class="grid gap-1 [overflow-wrap:anywhere]">
              {#each unsubmitted as account (account)}
                <li>{account}</li>
              {/each}
            </ul>
          </div>
        {/if}
      {/if}
      <Dialog.Footer>
        {#if !loaded && error}<Button id="direct-share-refresh" variant="outline" disabled={!!busy} onclick={async () => {
          const reconciling = selected.some(account => outcomes.get(account) === 'uncertain');
          await load();
          if (reconciling && loaded) {
            await tick();
            accountInput?.focus();
          } else await focusAccessAction();
        }}>Refresh access</Button>{/if}
        <Button variant="outline" disabled={!!busy} onclick={onclose}>Close</Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

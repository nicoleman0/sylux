<script module lang="ts">
  const clipboardWrite = $state({ pending: false });
</script>

<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { Combobox } from 'bits-ui';
  import X from '@lucide/svelte/icons/x';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { HttpError, type ApiClient } from './api';
  import { locationHash } from './browsing-context';
  import { DirectSharingApi, type DirectGrant, type GrantPermission, type GrantSettings } from './direct-grants';
  import type { Entry } from './listing';

  let { client, entry, active, publication, onchanged, busy = $bindable(''), confirmingPublication = $bindable(false) }: {
    client: ApiClient; entry: Entry; active: boolean; publication: boolean; onchanged?: () => void; busy?: string; confirmingPublication?: boolean;
  } = $props();
  const library = $derived(entry.kind === 'folder' && entry.parent_id === null);
  const itemKind = $derived(entry.kind === 'file' ? 'file' : 'folder');
  const sharing = $derived(new DirectSharingApi(client));
  let grants = $state<DirectGrant[]>([]);
  let handle = $state('');
  let selected = $state<string[]>([]);
  let permission = $state<GrantPermission>('read');
  let publicLinkWrites = $state(false);
  const outcomeMessages = $derived({
    retry: 'Share failed. Try again.',
    unavailable: `Share failed. Account or ${itemKind} unavailable.`,
    uncertain: 'Share unconfirmed',
    'not-observed': 'No direct access when checked. You can retry.',
  });
  const outcomes = new SvelteMap<string, { kind: keyof typeof outcomeMessages; requested: GrantSettings }>();
  const mismatches = new SvelteMap<string, GrantSettings>();
  let pendingAccessChange: { id: string; requested: GrantSettings } | null = null;
  let pickerOpen = $state(false);
  let selectionAnnouncement = $state('');
  let lookup = $state<{ query: string; items: string[] } | 'pending' | 'failed' | null>(null);
  const matches = $derived(lookup && typeof lookup !== 'string' && lookup.query === handle.trim()
    ? [...new Set(lookup.items)].filter(account => !selected.includes(account) && !grants.some(grant => grant.handle === account))
    : []);
  const showMatches = $derived(pickerOpen && !busy && matches.length > 0);
  let lookupAttempt = $state(0);
  let accountInput = $state<HTMLInputElement | null>(null);
  let panel = $state<HTMLDivElement | null>(null);
  type Feedback = { error?: string; notice?: string };
  let namedFeedback = $state<Feedback>({});
  let publicationFeedback = $state<Feedback>({});
  type Copy = { grantId: string; handle: string; address: string; stage: 'pending' | 'copied' | 'failed' };
  let copy = $state.raw<Copy | null>(null);
  const copyNotice = $derived(copy?.stage === 'copied' ? `Link for ${copy.handle} copied.`
    : copy?.stage === 'failed' ? `Could not copy link for ${copy.handle}. Copy it from the address field.` : '');
  let loadFailed = $state(false);
  let loaded = $state(false);
  const feedback = $derived(publication ? publicationFeedback : namedFeedback);
  const error = $derived(loadFailed ? 'Could not load access. Try again.' : feedback.error);
  const needsRefresh = $derived(!loaded && !!(loadFailed || namedFeedback.error || publicationFeedback.error));
  let publicationId = $state<string | null>(null);
  const controller = new AbortController();

  onMount(() => {
    void load();
    return () => controller.abort();
  });

  $effect(() => {
    if (!active || publication) pickerOpen = false;
    if (!active && entry.kind === 'file') namedFeedback.notice = undefined;
  });

  $effect(() => {
    if (!active || publication || busy) copy = null;
  });

  $effect(() => {
    const query = handle.trim();
    const entryId = entry.id;
    const api = sharing;
    if (!active || publication || !query || !loaded || busy) {
      lookup = null;
      return;
    }
    return lookupAccounts(api, entryId, query, lookupAttempt);
  });

  function lookupAccounts(api: DirectSharingApi, entryId: string, query: string, attempt: number): () => void {
    const request = new AbortController();
    lookup = 'pending';
    const timer = setTimeout(async () => {
      try {
        const { items } = await api.recipients(entryId, query, request.signal);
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

  function accessLabel(settings: GrantSettings): string {
    if (settings.permission === 'read') return 'Read only';
    return settings.allow_public_link_writes ? 'Write with public contributions' : 'Write with public contributions blocked';
  }

  function accessMatches(actual: DirectGrant, requested: GrantSettings): boolean {
    return actual.permission === requested.permission
      && actual.allow_public_link_writes === requested.allow_public_link_writes;
  }

  function settleAccount(account: string, requested: GrantSettings, saved: DirectGrant): boolean {
    selected = selected.filter(item => item !== account);
    outcomes.delete(account);
    if (accessMatches(saved, requested)) {
      mismatches.delete(saved.id);
      return true;
    }
    mismatches.set(saved.id, requested);
    return false;
  }

  function reconcileAccessChange(observed: DirectGrant, requested: GrantSettings): boolean {
    if (accessMatches(observed, requested)) {
      mismatches.delete(observed.id);
      return true;
    }
    const earlier = mismatches.get(observed.id);
    if (!earlier || accessMatches(observed, earlier)) mismatches.set(observed.id, requested);
    return false;
  }

  function observeAccess(response: Awaited<ReturnType<DirectSharingApi['grants']>>): number {
    if (!Array.isArray(response.items)) throw new Error('Invalid direct access list');
    grants = response.items;
    publicationId = response.publication_id;
    for (const [id, requested] of mismatches) {
      const grant = grants.find(item => item.id === id);
      if (!grant || accessMatches(grant, requested)) mismatches.delete(id);
    }
    if (pendingAccessChange) {
      const { id, requested } = pendingAccessChange;
      const observed = grants.find(grant => grant.id === id);
      if (observed) reconcileAccessChange(observed, requested);
      pendingAccessChange = null;
    }
    let confirmed = 0;
    for (const account of selected) {
      const observed = grants.find(grant => grant.handle === account);
      const attempt = outcomes.get(account);
      if (observed && attempt) {
        if (settleAccount(account, attempt.requested, observed)) confirmed++;
      } else if (observed) {
        selected = selected.filter(item => item !== account);
      } else if (attempt?.kind === 'uncertain') {
        outcomes.set(account, { ...attempt, kind: 'not-observed' });
      }
    }
    return confirmed;
  }

  async function load(): Promise<void> {
    const reconciling = !loaded && grants.length > 0;
    busy = 'load';
    loadFailed = false;
    namedFeedback = {};
    publicationFeedback = {};
    try {
      const response = await sharing.grants(entry.id, controller.signal);
      if (!controller.signal.aborted) {
        const confirmed = observeAccess(response);
        if (reconciling || confirmed) onchanged?.();
        if (confirmed) namedFeedback.notice = `Direct access confirmed for ${confirmed} ${confirmed === 1 ? 'account' : 'accounts'}.`;
        loaded = true;
      }
    } catch {
      if (!controller.signal.aborted) { loaded = false; loadFailed = true; }
    } finally { busy = ''; }
  }

  async function copyLink(grant: DirectGrant): Promise<void> {
    if (busy || !loaded || grant.suspended || clipboardWrite.pending) return;
    const hash = locationHash({
      destination: 'shared',
      folder: entry.kind === 'folder' ? entry.id : '',
      file: entry.kind === 'file' ? entry.id : undefined,
      grant: grant.id,
      query: '',
      sort: 'name_asc',
    });
    const address = new URL(hash, window.location.origin).href;
    const pending: Copy = { grantId: grant.id, handle: grant.handle, address, stage: 'pending' };
    copy = pending;
    clipboardWrite.pending = true;
    namedFeedback.notice = undefined;
    let stage: Copy['stage'];
    try {
      await navigator.clipboard.writeText(address);
      stage = 'copied';
    } catch {
      stage = 'failed';
    } finally {
      clipboardWrite.pending = false;
    }
    await tick();
    if (!controller.signal.aborted && copy === pending) copy = { ...pending, stage };
  }

  function holdFocus(trigger: Element | null): void {
    // Keep focus inside the panel when the result removes the active control.
    if (trigger && document.activeElement === trigger) panel?.focus({ preventScroll: true });
  }

  async function add(): Promise<void> {
    if (busy || !loaded || !selected.length) return;
    const initialPermission = library ? permission : 'read';
    const initialAccess: GrantSettings = {
      permission: initialPermission,
      allow_public_link_writes: initialPermission === 'write' && publicLinkWrites,
    };
    const targets = selected.map(account => ({
      account, requested: outcomes.get(account)?.requested ?? initialAccess,
    }));
    for (const { account } of targets) outcomes.delete(account);
    const trigger = document.activeElement;
    busy = 'add'; namedFeedback = {};
    pickerOpen = false;
    selectionAnnouncement = '';
    let shared = 0;
    try {
      for (const { account, requested } of targets) {
        try {
          const saved = await sharing.grant(entry.id, account, controller.signal, requested.permission === 'write' ? requested : undefined);
          if (controller.signal.aborted) return;
          grants = [...grants.filter(grant => grant.id !== saved.id), saved].sort((a, b) => a.handle.localeCompare(b.handle));
          if (settleAccount(account, requested, saved)) shared++;
        } catch (failure) {
          if (controller.signal.aborted) return;
          if (failure instanceof HttpError && [401, 403, 404].includes(failure.status)) {
            outcomes.set(account, { kind: failure.status === 404 ? 'unavailable' : 'retry', requested });
          } else {
            outcomes.set(account, { kind: 'uncertain', requested });
          }
        }
      }
      permission = 'read';
      publicLinkWrites = false;
      if (shared) onchanged?.();
      if (shared) namedFeedback.notice = `Shared with ${shared} ${shared === 1 ? 'account' : 'accounts'}.`;
      if (targets.some(({ account }) => outcomes.get(account)?.kind === 'uncertain')) {
        loaded = false;
        namedFeedback.error = 'Could not confirm some shares. Refresh access before trying again.';
      }
    } finally { busy = ''; }
    holdFocus(trigger);
    await tick();
    if (!controller.signal.aborted && document.activeElement === panel) {
      if (loaded) accountInput?.focus();
      else document.getElementById('direct-share-refresh')?.focus();
    }
  }

  async function changeAccess(grant: DirectGrant, control: 'permission' | 'public'): Promise<void> {
    if (busy || !loaded || !library) return;
    const requested: GrantSettings = control === 'public'
      ? { permission: 'write', allow_public_link_writes: !grant.allow_public_link_writes }
      : { permission: grant.permission === 'write' ? 'read' : 'write', allow_public_link_writes: false };
    const trigger = document.activeElement;
    busy = `${control}-${grant.id}`; namedFeedback = {};
    const confirmation = control === 'permission'
      ? `${grant.handle} now has ${requested.permission === 'write' ? 'write' : 'read-only'} access.`
      : `Contributions to folders with public links ${requested.allow_public_link_writes ? 'allowed' : 'blocked'} for ${grant.handle}.`;

    function report(observed: DirectGrant | undefined): void {
      if (observed && reconcileAccessChange(observed, requested)) {
        namedFeedback.notice = confirmation;
      } else if (observed) {
        namedFeedback.error = 'Access differs from your request. Review the current access.';
      } else {
        namedFeedback.error = 'The grant is no longer available. Review the current access.';
      }
    }

    try {
      const saved = await sharing.setPermission(grant.id, requested, grant.permission_version, controller.signal);
      if (controller.signal.aborted) return;
      grants = grants.map(item => item.id === saved.id ? saved : item);
      report(saved);
    } catch {
      if (controller.signal.aborted) return;
      try {
        const latest = await sharing.grants(entry.id, controller.signal);
        if (controller.signal.aborted) return;
        observeAccess(latest);
        report(grants.find(item => item.id === grant.id));
      } catch {
        if (controller.signal.aborted) return;
        pendingAccessChange = { id: grant.id, requested };
        loaded = false; namedFeedback.error = 'Could not confirm the change. Refresh access before trying again.';
      }
    } finally { busy = ''; }
    holdFocus(trigger);
    await tick();
    if (!controller.signal.aborted && document.activeElement === panel) {
      const row = document.getElementById(`direct-share-permission-${grant.id}`);
      if (!loaded) document.getElementById('direct-share-refresh')?.focus();
      else if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
      else (row ?? accountInput)?.focus();
    }
  }

  async function revoke(grant: DirectGrant): Promise<void> {
    if (busy || !loaded) return;
    const trigger = document.activeElement;
    busy = grant.id; namedFeedback = {};
    try {
      await sharing.revoke(grant.id, controller.signal);
      if (controller.signal.aborted) return;
      grants = grants.filter(item => item.id !== grant.id);
      mismatches.delete(grant.id);
      onchanged?.();
      namedFeedback.notice = `Revoked access for ${grant.handle}.`;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!(failure instanceof HttpError) || failure.status === 404 || failure.status >= 500) {
        try {
          const response = await sharing.grants(entry.id, controller.signal);
          if (controller.signal.aborted) return;
          observeAccess(response);
          onchanged?.();
          namedFeedback.notice = grants.some(item => item.handle === grant.handle)
            ? `${grant.handle} still has direct access to this ${itemKind}.`
            : `${grant.handle} has no direct access to this ${itemKind}.`;
        } catch {
          if (controller.signal.aborted) return;
          loaded = false;
        }
      } else {
        loaded = false;
      }
      if (!loaded) namedFeedback.error = 'Could not confirm revocation. Refresh access before trying again.';
    } finally { busy = ''; }
    if (!loaded || !grants.some(item => item.id === grant.id)) {
      holdFocus(trigger);
      await tick();
      if (!controller.signal.aborted && document.activeElement === panel) {
        (loaded ? accountInput : document.getElementById('direct-share-refresh'))?.focus();
      }
    }
  }

  async function reviewPublication(): Promise<void> {
    if (busy || !loaded) return;
    publicationFeedback = {};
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
      const target = !loaded ? 'direct-share-refresh' : publication ? 'review-publication' : 'direct-share-handle';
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
        publicationFeedback.notice = 'Publication withdrawn.';
      } else {
        const result = await sharing.publish(entry.id, controller.signal);
        publicationId = result.id;
        publicationFeedback.notice = 'Library published.';
      }
    } catch {
      if (!controller.signal.aborted) {
        loaded = false;
        publicationFeedback.error = 'Could not confirm the change. Refresh access before trying again.';
      }
    } finally {
      confirmingPublication = false;
      busy = '';
    }
    await focusAccessAction();
  }
</script>

<div hidden={!active}>
  <div class="grid gap-4 outline-none" aria-busy={!!busy} tabindex="-1" bind:this={panel}>
    {#if confirmingPublication}
      <section class="grid gap-3" aria-labelledby="publication-confirmation">
        <h2 id="publication-confirmation" class="font-medium [overflow-wrap:anywhere]">{publicationId ? `Withdraw publication of ${entry.name}?` : `Publish ${entry.name}?`}</h2>
        <p class="text-muted-foreground">
          {#if publicationId}
            This library will disappear from Public. Any separate direct shares stay in place.
          {:else}
            Everyone signed in now or in the future can browse, search, preview PDFs and download individual files in this library, including files added later. WebDAV cannot upload files, create folders or move new content into this published library.
          {/if}
        </p>
        <div class="flex flex-wrap gap-2">
          <Button id="cancel-publication" variant="outline" disabled={!!busy} onclick={cancelPublication}>Cancel</Button>
          <Button aria-disabled={!!busy} aria-busy={busy === 'publication'} onclick={changePublication}>
            {publicationId ? (busy ? 'Withdrawing…' : 'Withdraw publication') : (busy ? 'Publishing…' : 'Publish library')}
          </Button>
        </div>
      </section>
    {:else if loaded && publication}
      <section class="grid gap-2" aria-labelledby="library-publication-heading">
        <h2 id="library-publication-heading" class="font-medium">Public</h2>
        <p class="text-muted-foreground">{publicationId ? 'Published. Everyone signed in has read-only access.' : 'Unpublished. Publish to give everyone signed in read-only access.'}</p>
        <Button id="review-publication" variant="outline" class="justify-self-start" disabled={!!busy} onclick={reviewPublication}>
          {publicationId ? 'Withdraw publication…' : 'Publish library…'}
        </Button>
      </section>
    {:else if loaded}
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
                    <span class="block text-xs {outcome.kind === 'not-observed' ? 'text-muted-foreground' : 'text-destructive'}" role="status">
                      {outcomeMessages[outcome.kind]}
                      {#if library}<span class="block">Requested permission: {accessLabel(outcome.requested)}</span>{/if}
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
        {#if library && (permission === 'write' || grants.some(item => item.permission === 'write'))}
          <p id="direct-share-public-help" class="text-sm text-muted-foreground">Anyone with a public link to a folder can see files and folders this person adds or moves there, and files they replace there.</p>
        {/if}
        <div class="flex flex-wrap items-end gap-2">
          {#if library}
            <div class="grid gap-1">
              <Label for="direct-share-permission">Permission</Label>
              <select id="direct-share-permission" class="h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring" bind:value={permission}
                onchange={(event) => { if (event.currentTarget.value === 'read') publicLinkWrites = false; }} disabled={!!busy}>
                <option value="read">Read only</option>
                <option value="write">Write</option>
              </select>
              {#if permission === 'write'}
                <label class="flex min-h-9 items-center gap-2 text-sm">
                  <input type="checkbox" bind:checked={publicLinkWrites} disabled={!!busy} aria-describedby="direct-share-public-help" />
                  Allow contributions to folders with public links
                </label>
              {/if}
            </div>
          {/if}
          <Button disabled={!selected.length && busy !== 'add'}
            aria-disabled={!!busy || !selected.length} aria-busy={busy === 'add'} onclick={add}>
            {busy === 'add' ? 'Sharing…' : 'Share'}
          </Button>
        </div>
      </div>
      {#if grants.length}
        {#if grants.some(item => !item.suspended)}
          <p id="direct-share-link-help" class="text-sm text-muted-foreground">Only the named recipient can open their link after signing in.</p>
        {/if}
        <ul aria-label="Accounts with direct access" class="-mx-1.5 max-h-48 divide-y overflow-auto px-1.5">
          {#each grants as item (item.id)}
            {@const requested = mismatches.get(item.id)}
            <li class="flex min-h-11 flex-wrap items-center justify-between gap-2 py-1">
              <span class="min-w-0 [overflow-wrap:anywhere]">
                {item.handle}
                <span class="block text-xs text-muted-foreground">{item.suspended ? 'Access suspended' : accessLabel(item)}</span>
                {#if requested}
                  <span class="block text-xs" role="status">Existing access kept. Requested permission: {accessLabel(requested)}.</span>
                {/if}
              </span>
              <div class="flex flex-wrap justify-end gap-1">
                {#if library && item.permission_version}
                  {@const action = busy === `permission-${item.id}` ? 'Saving…' : item.permission === 'write' ? 'Make read-only' : 'Allow write'}
                  <Button variant="outline" size="sm" aria-disabled={!!busy} aria-busy={busy === `permission-${item.id}`} aria-label={`${action} for ${item.handle}`} id={`direct-share-permission-${item.id}`} onclick={() => changeAccess(item, 'permission')}>
                    {action}
                  </Button>
                {/if}
                {#if library && item.permission === 'write' && item.permission_version}
                  {@const action = item.allow_public_link_writes ? 'Block contributions to folders with public links' : 'Allow contributions to folders with public links'}
                  <Button variant="outline" size="sm" class="h-auto min-h-9 whitespace-normal" aria-disabled={!!busy}
                    aria-busy={busy === `public-${item.id}`} aria-label={`${action} for ${item.handle}`}
                    aria-describedby="direct-share-public-help" onclick={() => changeAccess(item, 'public')}>
                    {busy === `public-${item.id}` ? 'Saving…' : action}
                  </Button>
                {/if}
                {#if !item.suspended}
                  {@const copying = copy?.stage === 'pending' && copy.grantId === item.id}
                  <Button variant="outline" size="sm" class="pointer-coarse:min-h-[var(--control-height-touch)]"
                    aria-disabled={!!busy || clipboardWrite.pending} aria-busy={copying} aria-label={`Copy link for ${item.handle}`}
                    aria-describedby="direct-share-link-help" onclick={() => copyLink(item)}>{copying ? 'Copying…' : 'Copy link'}</Button>
                {/if}
                <Button variant="destructive" size="sm" aria-disabled={!!busy} aria-busy={busy === item.id} aria-label={`Revoke access for ${item.handle}`} onclick={() => revoke(item)}>{busy === item.id ? 'Revoking…' : 'Revoke'}</Button>
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="text-muted-foreground">No accounts have direct access.</p>
      {/if}
    {:else if busy === 'load'}
      <p role="status">Loading access…</p>
    {/if}
    {#if !confirmingPublication}
      {#if error}<p role="alert">{error}</p>{/if}
      <p role="status" class="[overflow-wrap:anywhere]" class:sr-only={!copyNotice && !feedback.notice}>{copyNotice || feedback.notice}</p>
      {#if copy?.stage === 'failed'}
        <div class="grid min-w-0 gap-2">
          <Label for="direct-share-address" class="[overflow-wrap:anywhere]">Share address for {copy.handle}</Label>
          <Input id="direct-share-address" readonly value={copy.address} onfocus={(event) => event.currentTarget.select()} />
        </div>
      {/if}
      {#if !publication && !loaded && selected.length}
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
                  <span class="block text-xs text-muted-foreground">
                    {outcomeMessages[outcome.kind]}
                    {#if library}<span class="block">Requested permission: {accessLabel(outcome.requested)}</span>{/if}
                  </span>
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
      {#if needsRefresh}
        {#if !error}<p class="text-muted-foreground">Refresh access to see current sharing settings.</p>{/if}
        <Button id="direct-share-refresh" variant="outline" class="justify-self-start" disabled={!!busy} onclick={async () => {
          const reconciling = selected.some(account => outcomes.get(account)?.kind === 'uncertain');
          await load();
          if (!publication && reconciling && loaded) {
            await tick();
            accountInput?.focus();
          } else await focusAccessAction();
        }}>Refresh access</Button>
      {/if}
    {/if}
  </div>
</div>

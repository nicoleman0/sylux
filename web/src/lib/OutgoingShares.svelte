<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import { HttpError, type ApiClient } from './api';
  import { DirectSharingApi, type OutgoingGrant, type OutgoingPublication, type OutgoingShares, outgoingAudience } from './direct-grants';

  // The Account route loads `initial` before it commits, so the section never appears busy.
  let { client, initial }: { client: ApiClient; initial: OutgoingShares | 'error' } = $props();
  const sharing = $derived(new DirectSharingApi(client));
  const loaded = untrack(() => initial === 'error' ? null : initial);
  let grants = $state<OutgoingGrant[]>(loaded?.grants ?? []);
  let publications = $state<OutgoingPublication[]>(loaded?.publications ?? []);
  let loading = $state(false);
  let loadError = $state(!loaded);
  let revoking = $state<string | null>(null);
  let error = $state('');
  let status = $state('');
  let heading = $state<HTMLHeadingElement | null>(null);
  const controller = new AbortController();

  onDestroy(() => controller.abort());

  async function load(): Promise<boolean> {
    loadError = false;
    try {
      const result = await sharing.outgoing(controller.signal);
      if (controller.signal.aborted) return false;
      grants = result.grants;
      publications = result.publications;
      return true;
    } catch {
      if (!controller.signal.aborted) loadError = true;
      return false;
    } finally {
      loading = false;
    }
  }

  async function revoke(grant: OutgoingGrant): Promise<void> {
    if (revoking) return;
    revoking = grant.id;
    error = '';
    status = '';
    const index = grants.findIndex(item => item.id === grant.id);
    try {
      await sharing.revoke(grant.id, controller.signal);
      if (controller.signal.aborted) return;
      grants = grants.filter(item => item.id !== grant.id);
      status = `Removed ${grant.handle}'s share of ${grant.item}.`;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof HttpError && failure.status === 404) {
        grants = grants.filter(item => item.id !== grant.id);
        status = `${grant.handle}'s share of ${grant.item} was already removed.`;
      } else {
        error = `Could not confirm that ${grant.handle}'s share of ${grant.item} was removed. Checking the list; select Revoke again if it is still shown.`;
        await load();
      }
    } finally {
      revoking = null;
    }
    await tick();
    const next = grants[Math.min(index, grants.length - 1)];
    const target = next ? document.getElementById(`outgoing-revoke-${next.id}`) : heading;
    target?.focus();
  }
</script>

<section class="settings-section" aria-labelledby="outgoing-heading" aria-busy={loading || !!revoking}>
  <h2 id="outgoing-heading" tabindex="-1" bind:this={heading}>Shared with accounts</h2>
  <p class="section-description">Revoking removes the selected share right away. The account keeps any access from other shares or published libraries.</p>
  <div aria-live="polite" class="min-h-6 text-sm text-muted-foreground">{#if status}<p role="status">{status}</p>{/if}</div>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if loading}
    <p class="text-sm text-muted-foreground">Loading shares…</p>
  {:else if loadError && !grants.length && !publications.length}
    <p role="alert">Could not load shares.</p>
    <Button variant="outline" onclick={() => { loading = true; void load(); }}>Try again</Button>
  {:else if !grants.length && !publications.length}
    <p class="text-sm text-muted-foreground">You have not shared anything with other accounts.</p>
  {:else}
    <ul class="grid gap-3" aria-label="Outgoing shares">
      {#each grants as grant (grant.id)}
        <li class="flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0">
            <p class="font-medium [overflow-wrap:anywhere]">{grant.item}</p>
            <p class="text-sm text-muted-foreground [overflow-wrap:anywhere]">
              {outgoingAudience(grant)}{grant.location ? ` · in ${grant.location}` : ''}
            </p>
          </div>
          <Button id={`outgoing-revoke-${grant.id}`} variant="outline" size="sm"
            aria-label={`Revoke ${grant.handle}'s access to ${grant.item}`}
            aria-disabled={!!revoking} aria-busy={revoking === grant.id}
            onclick={() => revoke(grant)}>{revoking === grant.id ? 'Revoking…' : 'Revoke'}</Button>
        </li>
      {/each}
      {#each publications as publication (publication.id)}
        <li class="min-w-0">
          <p class="font-medium [overflow-wrap:anywhere]">{publication.name}</p>
          <p class="text-sm text-muted-foreground">Listed for all signed-in members. Manage it from the library's Share dialog.</p>
        </li>
      {/each}
    </ul>
  {/if}
</section>

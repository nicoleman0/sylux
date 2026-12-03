<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import { HttpError, type ApiClient } from './api';
  import { DirectSharingApi, type OutgoingGrant, outgoingAudience } from './direct-grants';
  import type { OutgoingInventory } from './outgoing-inventory.svelte';
  import { watchFocus } from './focus-watch';

  // The Account route starts `inventory` reads; this section only presents it and revokes.
  let { client, inventory }: { client: ApiClient; inventory: OutgoingInventory } = $props();
  const sharing = $derived(new DirectSharingApi(client));
  let revoking = $state<string | null>(null);
  let retrying = $state(false);
  let error = $state('');
  let status = $state('');
  let heading = $state<HTMLHeadingElement | null>(null);
  const controller = new AbortController();
  const grants = $derived(inventory.grants);
  const publications = $derived(inventory.publications);
  const empty = $derived(!grants.length && !publications.length);

  onDestroy(() => controller.abort());

  // Reads started here end with this view, and focus moves only if the user left it in place.
  async function retry(event: MouseEvent): Promise<void> {
    if (retrying) return;
    const trigger = event.currentTarget as HTMLElement;
    const hadFocus = document.activeElement === trigger;
    const watched = watchFocus(trigger);
    retrying = true;
    const applied = await inventory.load(controller.signal);
    watched.stop();
    if (controller.signal.aborted) return;
    retrying = false;
    await tick();
    if (applied && hadFocus && watched.mayFocus()) heading?.focus();
  }

  async function revoke(grant: OutgoingGrant): Promise<void> {
    if (revoking) return;
    revoking = grant.id;
    error = '';
    status = '';
    const index = grants.findIndex(item => item.id === grant.id);
    const watched = watchFocus(document.getElementById(`outgoing-revoke-${grant.id}`));
    try {
      await sharing.revoke(grant.id, controller.signal);
      if (controller.signal.aborted) return;
      inventory.remove(grant.id);
      status = `Removed ${grant.handle}'s share of ${grant.item}.`;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof HttpError && failure.status === 404) {
        inventory.remove(grant.id);
        status = `${grant.handle}'s share of ${grant.item} was already removed.`;
      } else {
        error = `Could not confirm that ${grant.handle}'s share of ${grant.item} was removed. Checking the list; select Revoke again if it is still shown.`;
        await inventory.load(controller.signal);
        if (controller.signal.aborted) return;
      }
    } finally {
      revoking = null;
      watched.stop();
    }
    await tick();
    if (!watched.mayFocus()) return;
    const next = grants[Math.min(index, grants.length - 1)];
    const target = next ? document.getElementById(`outgoing-revoke-${next.id}`) : heading;
    target?.focus();
  }
</script>

<section class="settings-section" aria-labelledby="outgoing-heading" aria-busy={inventory.status === 'loading' || !!revoking}>
  <h2 id="outgoing-heading" tabindex="-1" bind:this={heading}>Shared with accounts</h2>
  <p class="section-description">Revoking removes the selected share right away. The account keeps any access from other shares or published libraries.</p>
  <div aria-live="polite" class="min-h-6 text-sm text-muted-foreground">{#if status}<p role="status">{status}</p>{/if}</div>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if inventory.status === 'error'}<p role="alert">{inventory.loaded ? 'Could not refresh shares. This list may be out of date.' : 'Could not load shares.'}</p>{/if}
  {#if inventory.status === 'error' || retrying}
    <Button variant="outline" aria-disabled={retrying} aria-busy={retrying} onclick={retry}>{retrying ? 'Loading…' : 'Try again'}</Button>
  {/if}
  {#if !inventory.loaded}
    {#if inventory.status !== 'error'}<p class="text-sm text-muted-foreground">Loading shares…</p>{/if}
  {:else if empty}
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

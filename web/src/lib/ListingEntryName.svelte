<script lang="ts">
  import { flushSync, type Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { Tooltip } from 'bits-ui';
  import FileIcon from '@lucide/svelte/icons/file';
  import FileSpreadsheetIcon from '@lucide/svelte/icons/file-spreadsheet';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import ImageIcon from '@lucide/svelte/icons/image';
  import type { Entry } from '$lib/listing';
  import { isImagePreviewName, isTextPreviewName } from '$lib/preview';

  let { entry, children, ...buttonProps }: Pick<HTMLButtonAttributes, 'disabled' | 'onclick' | 'aria-label' | 'aria-describedby'> & {
    entry: Pick<Entry, 'kind' | 'name'>;
    children?: Snippet;
  } = $props();

  let keyboardAnchor = $state<HTMLButtonElement | null>(null);
  let filename = $state<HTMLSpanElement | null>(null);
  let clipped = $state(false);
  let dismissed = $state(false);

  const dot = $derived(entry.name.lastIndexOf('.'));
  const hasExtension = $derived(entry.kind === 'file' && dot > 0 && dot < entry.name.length - 1);
  const extension = $derived(hasExtension ? entry.name.slice(dot).toLowerCase() : '');

  function focusName(event: FocusEvent & { currentTarget: HTMLButtonElement }): void {
    dismissed = false;
    keyboardAnchor = event.currentTarget.matches(':focus-visible') ? event.currentTarget : null;
  }

  function dismissName(event: KeyboardEvent): void {
    if (event.key === 'Escape' && keyboardAnchor && clipped && !dismissed) {
      // Remove the tooltip's Escape listener before the list handles the same key.
      flushSync(() => { dismissed = true; });
    }
  }

  $effect(() => {
    if (!keyboardAnchor || !filename) return;
    const label = filename;
    const parts = [label, ...label.children];
    const measure = () => {
      clipped = parts.some(part => part.scrollWidth > part.clientWidth || part.scrollHeight > part.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    return () => observer.disconnect();
  });
</script>

<button {...buttonProps} type="button" class="item-name" title={entry.name}
  onfocus={focusName} onkeydown={dismissName} onblur={() => { keyboardAnchor = null; clipped = false; }}>
  <span class:folder-icon={entry.kind === 'folder'} class="entry-glyph" aria-hidden="true">
    {#if entry.kind === 'folder'}
      <FolderIcon />
    {:else if extension && isImagePreviewName(entry.name)}
      <ImageIcon />
    {:else if extension === '.pdf'}
      <FileIcon /><span class="pdf-mark">PDF</span>
    {:else if extension === '.csv'}
      <FileSpreadsheetIcon />
    {:else if extension && isTextPreviewName(entry.name)}
      <FileTextIcon />
    {:else}
      <FileIcon />
    {/if}
  </span>
  <span class="item-label">
    <span bind:this={filename} class="filename" class:has-extension={hasExtension}>{#if hasExtension}<span class="filename-base">{entry.name.slice(0, dot)}</span><span class="filename-extension">{entry.name.slice(dot)}</span>{:else}{entry.name}{/if}</span>
    {@render children?.()}
  </span>
</button>

{#if keyboardAnchor && clipped && !dismissed && !buttonProps.disabled}
  <Tooltip.Provider>
    <Tooltip.Root open disableHoverableContent onOpenChange={(open) => { dismissed = !open; }}>
      <Tooltip.Portal>
        <Tooltip.Content customAnchor={keyboardAnchor} side="bottom" sideOffset={8} align="start"
          collisionPadding={8} strategy="fixed" hideWhenDetached aria-hidden="true"
          class="filename-reveal z-50 rounded-md border bg-popover px-3 py-2 text-popover-foreground shadow-md">
          {entry.name}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  </Tooltip.Provider>
{/if}

<style>
  :global(.filename-reveal) {
    inline-size: max-content;
    max-inline-size: min(28rem, calc(100vw - 16px));
    white-space: break-spaces;
    overflow-wrap: anywhere;
    unicode-bidi: plaintext;
  }

  .entry-glyph { position: relative; }
  .pdf-mark {
    position: absolute;
    inset: 51% 0 auto;
    background: var(--muted-foreground);
    color: var(--background);
    border-radius: 1px;
    text-align: center;
    font-size: 8px;
    font-weight: var(--weight-heading);
    line-height: 1;
  }

  .filename { font-weight: var(--weight-control); }
  .filename.has-extension { display: flex; }
  .filename-base, .filename-extension { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .filename-extension { flex: none; max-width: 50%; }

  @media (max-width: 620px) {
    .filename.has-extension { display: block; }
  }
</style>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import FileIcon from '@lucide/svelte/icons/file';
  import FileSpreadsheetIcon from '@lucide/svelte/icons/file-spreadsheet';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import ImageIcon from '@lucide/svelte/icons/image';
  import type { Entry } from '$lib/listing';
  import { isImagePreviewName, isTextPreviewName } from '$lib/preview';

  let { entry, children }: { entry: Pick<Entry, 'kind' | 'name'>; children?: Snippet } = $props();

  const dot = $derived(entry.name.lastIndexOf('.'));
  const hasExtension = $derived(entry.kind === 'file' && dot > 0 && dot < entry.name.length - 1);
  const extension = $derived(hasExtension ? entry.name.slice(dot).toLowerCase() : '');
</script>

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
  <span class="filename" class:has-extension={hasExtension}>{#if hasExtension}<span class="filename-base">{entry.name.slice(0, dot)}</span><span class="filename-extension">{entry.name.slice(dot)}</span>{:else}{entry.name}{/if}</span>
  {@render children?.()}
</span>

<style>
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

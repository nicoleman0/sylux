<script lang="ts">
  import { tick } from 'svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';

  let { src, name, onerror }: { src: string; name: string; onerror: () => void } = $props();
  let viewport: HTMLDivElement;
  let image: HTMLImageElement;
  let width = $state(0);
  let height = $state(0);
  let naturalWidth = $state(0);
  let naturalHeight = $state(0);
  let mode = $state<'whole' | 'width' | 'actual' | 'custom'>('whole');
  let customScale = $state(1);

  const widthScale = $derived(naturalWidth && width ? width / naturalWidth : 1);
  const wholeScale = $derived(naturalHeight && height ? Math.min(1, widthScale, height / naturalHeight) : 1);
  const scale = $derived(mode === 'whole' ? wholeScale : mode === 'width' ? widthScale : mode === 'actual' ? 1 : customScale);
  const minScale = $derived(Math.min(0.05, wholeScale));
  const maxScale = $derived(Math.max(8, widthScale));
  const presets = [
    { mode: 'whole', text: 'Whole image' },
    { mode: 'width', text: 'Fit width' },
    { mode: 'actual', text: '100%' },
  ] as const;

  function load() {
    naturalWidth = image.naturalWidth;
    naturalHeight = image.naturalHeight;
  }

  function fit(next: typeof presets[number]['mode']) {
    mode = next;
    viewport.scrollTo(0, 0);
  }

  async function zoom(factor: number) {
    const canvas = viewport;
    const raster = image;
    const before = raster.getBoundingClientRect();
    const frame = canvas.getBoundingClientRect();
    const x = frame.left + width / 2;
    const y = frame.top + height / 2;
    const horizontal = (x - before.left) / before.width;
    const vertical = (y - before.top) / before.height;

    customScale = Math.min(maxScale, Math.max(minScale, scale * factor));
    mode = 'custom';
    await tick();

    const after = raster.getBoundingClientRect();
    canvas.scrollBy(after.left + after.width * horizontal - x, after.top + after.height * vertical - y);
  }
</script>

<div class="image-controls" role="group" aria-label="Image sizing">
  {#each presets as preset (preset.mode)}
    <Button variant={mode === preset.mode ? 'secondary' : 'ghost'} size="sm" aria-label={preset.mode === 'actual' ? '100% (actual size)' : undefined}
      title={preset.mode === 'actual' ? 'Actual size' : undefined} aria-pressed={mode === preset.mode} disabled={!naturalWidth} onclick={() => fit(preset.mode)}>
      {preset.text}
    </Button>
  {/each}
  <div class="zoom-controls">
    <Button variant="ghost" size="icon-sm" aria-label="Zoom out" title="Zoom out"
      disabled={!naturalWidth || scale <= minScale} onclick={() => zoom(1 / 1.25)}><Minus /></Button>
    <output aria-label="Zoom level">{naturalWidth ? `${scale < 0.01 ? "<1" : Math.round(scale * 100)}%` : '–'}</output>
    <Button variant="ghost" size="icon-sm" aria-label="Zoom in" title="Zoom in"
      disabled={!naturalWidth || scale >= maxScale} onclick={() => zoom(1.25)}><Plus /></Button>
  </div>
</div>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (the overflowing image needs a keyboard scroll target) -->
<div class="image-viewport" role="region" aria-label="Image canvas" tabindex="0"
  bind:this={viewport} bind:clientWidth={width} bind:clientHeight={height}>
  <div class="image-stage">
    <img bind:this={image} {src} alt={name} draggable="false" onload={load} {onerror}
      style:width={naturalWidth ? `${naturalWidth * scale}px` : undefined}
      style:height={naturalHeight ? `${naturalHeight * scale}px` : undefined} />
  </div>
</div>

<style>
  .image-controls, .zoom-controls {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
  }
  .image-controls {
    flex-wrap: wrap;
    flex-shrink: 0;
    padding: 0.25rem 0.5rem;
    border-bottom: 1px solid var(--border);
  }
  output {
    min-inline-size: 6ch;
    text-align: center;
    font-family: var(--font-data);
    font-size: var(--type-meta);
  }
  .image-viewport {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overflow-anchor: none;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
    background: var(--muted);
  }
  .image-viewport:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .image-stage {
    display: grid;
    place-items: center;
    width: max-content;
    min-width: 100%;
    min-height: 100%;
  }
  @media (pointer: coarse) {
    .zoom-controls :global(button) { min-width: var(--control-height-touch); }
  }
  img {
    display: block;
    max-width: none;
  }
</style>

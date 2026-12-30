<script lang="ts">
  import { cn } from '$lib/utils';
  import { fade } from 'svelte/transition';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Flag from '@lucide/svelte/icons/flag';
  import ZoomIn from '@lucide/svelte/icons/zoom-in';
  import ZoomOut from '@lucide/svelte/icons/zoom-out';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Info from '@lucide/svelte/icons/info';
  import Play from '@lucide/svelte/icons/play';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import { t } from '$lib/i18n';
  import X from '@lucide/svelte/icons/x';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import Star from '@lucide/svelte/icons/star';
  import type { ColorLabel } from '../types/photo';
  import { labelSwatchClass } from '../stores/photoMarksStore';

  let {
    currentIndex,
    totalPhotos,
    canShowPrevious,
    canShowNext,
    onPrevious,
    onNext,
    zoomScale,
    zoomDisplayLabel,
    isOneToOne = false,
    isFitted = false,
    onZoomIn,
    onZoomOut,
    onResetZoom,
    onToggleZoomOneToOne,
    zoomLocked = false,
    onToggleZoomLock,
    maxZoom = 5.0,
    isPicked,
    isRejected = false,
    onTogglePick,
    onToggleReject,
    onUnflag,
    rating = 0,
    colorLabel = null,
    showInfo,
    onToggleInfo,
    onStartSlideshow,
    showUI = true,
  }: {
    currentIndex: number;
    totalPhotos: number;
    canShowPrevious: boolean;
    canShowNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
    zoomScale: number;
    zoomDisplayLabel?: string;
    isOneToOne?: boolean;
    isFitted?: boolean;
    onZoomIn: () => void;
    onZoomOut: () => void;
    onResetZoom: () => void;
    onToggleZoomOneToOne?: () => void;
    zoomLocked?: boolean;
    onToggleZoomLock?: () => void;
    maxZoom?: number;
    isPicked: boolean;
    isRejected?: boolean;
    onTogglePick: () => void;
    onToggleReject?: () => void;
    onUnflag: () => void;
    rating?: number;
    colorLabel?: ColorLabel | null;
    showInfo: boolean;
    onToggleInfo: () => void;
    onStartSlideshow?: () => void;
    showUI?: boolean;
  } = $props();

  const buttonClass =
    'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] disabled:pointer-events-none disabled:opacity-40';
  const activeButtonClass =
    'bg-accent text-[var(--lx-fg)] hover:bg-accent hover:text-[var(--lx-fg)]';

  let overflowOpen = $state(false);
  let menuRoot = $state<HTMLElement | null>(null);
  let triggerBtn = $state<HTMLButtonElement | null>(null);
  let menuItemBtn = $state<HTMLButtonElement | null>(null);

  function handleOverflowKeydown(event: KeyboardEvent) {
    if (!overflowOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      overflowOpen = false;
      triggerBtn?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      menuItemBtn?.focus();
    }
  }

  function handleOverflowOutsideClick(event: MouseEvent) {
    if (!overflowOpen) return;
    const target = event.target;
    if (target instanceof Node && !menuRoot?.contains(target)) {
      overflowOpen = false;
    }
  }

  $effect(() => {
    if (!showUI && overflowOpen) {
      overflowOpen = false;
    }
  });
</script>

<svelte:window
  onkeydowncapture={handleOverflowKeydown}
  onclickcapture={handleOverflowOutsideClick}
/>

<div
  class={`flex shrink-0 flex-col items-center justify-center transition-opacity duration-300 ${
    showUI ? 'opacity-100' : 'pointer-events-none opacity-0'
  }`}
>
  <div
    class="flex flex-wrap items-center justify-center gap-3 rounded-md border border-border bg-card/95 px-2.5 py-1 text-[var(--lx-fg)]"
  >
    <!-- Left cluster: navigation -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        disabled={!canShowPrevious}
        onclick={onPrevious}
        class={buttonClass}
        aria-label="Previous image (Left Arrow)"
        title="Previous image (Left Arrow)"
      >
        <ArrowLeft size={16} />
      </button>

      <div
        class="select-none px-1 text-xs font-medium tabular-nums text-[var(--lx-fg-muted)]"
      >
        {currentIndex + 1} / {totalPhotos}
      </div>

      <button
        type="button"
        disabled={!canShowNext}
        onclick={onNext}
        class={buttonClass}
        aria-label="Next image (Right Arrow)"
        title="Next image (Right Arrow)"
      >
        <ArrowRight size={16} />
      </button>
    </div>

    <div class="h-5 w-px bg-border" aria-hidden="true"></div>

    <!-- Center cluster: cull actions first -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        onclick={onTogglePick}
        class={cn(
          buttonClass,
          isPicked &&
            'bg-[var(--lx-pick)] text-[var(--lx-pick-fg)] hover:bg-[var(--lx-pick)] hover:text-[var(--lx-pick-fg)]',
        )}
        aria-label={isPicked ? 'Unflag pick (P)' : 'Pick (P)'}
        aria-pressed={isPicked}
        title={isPicked ? 'Picked (P)' : 'Pick (P)'}
      >
        <Flag size={16} class={isPicked ? 'fill-current' : ''} />
      </button>

      <button
        type="button"
        onclick={onToggleReject}
        class={cn(buttonClass, isRejected && activeButtonClass)}
        aria-label={isRejected ? 'Unflag reject (X)' : 'Reject (X)'}
        aria-pressed={isRejected}
        title={isRejected ? 'Rejected (X)' : 'Reject (X)'}
      >
        <X size={16} />
      </button>

      <button
        type="button"
        onclick={onUnflag}
        disabled={!isPicked && !isRejected}
        class={buttonClass}
        aria-label="Unflag (U)"
        title="Unflag (U)"
      >
        <Undo2 size={16} />
      </button>

      {#if rating > 0 || colorLabel}
        <span
          class="flex items-center gap-1 rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white"
        >
          {#if colorLabel}
            <span
              class={`h-2 w-2 rounded-full ${labelSwatchClass(colorLabel)}`}
              aria-hidden="true"
            ></span>
          {/if}
          {#if rating > 0}
            <Star size={11} class="fill-current" aria-hidden="true" />
            <span class="tabular-nums">{rating}</span>
          {/if}
        </span>
      {/if}
    </div>

    <div class="h-5 w-px bg-border" aria-hidden="true"></div>

    <!-- Right cluster: zoom, info, slideshow -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        disabled={zoomScale <= 1.0}
        onclick={onZoomOut}
        class={buttonClass}
        aria-label="Zoom out (Ctrl -)"
        title="Zoom out (Ctrl -)"
      >
        <ZoomOut size={15} />
      </button>

      <button
        type="button"
        onclick={() =>
          onToggleZoomOneToOne ? onToggleZoomOneToOne() : onResetZoom()}
        title={isOneToOne
          ? 'True 1:1 pixels — click to fit image (Z)'
          : isFitted
            ? 'Fit to window — click for true 1:1 pixels (Z)'
            : `Current zoom: ${zoomDisplayLabel ?? `${Math.round(zoomScale * 100)}%`} (Z)`}
        aria-label={`Zoom: ${zoomDisplayLabel ?? `${Math.round(zoomScale * 100)}%`}. ${
          isOneToOne ? 'Switch to fit' : 'Switch to true 1:1 zoom'
        }`}
        aria-pressed={isOneToOne}
        class="inline-flex h-7 min-w-[42px] cursor-pointer select-none items-center justify-center rounded-sm px-1.5 text-center text-xs font-medium tabular-nums text-[var(--lx-fg)] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
      >
        {zoomDisplayLabel ?? `${Math.round(zoomScale * 100)}%`}
      </button>

      <button
        type="button"
        disabled={zoomScale >= maxZoom}
        onclick={onZoomIn}
        class={buttonClass}
        aria-label="Zoom in (Ctrl +)"
        title="Zoom in (Ctrl +)"
      >
        <ZoomIn size={15} />
      </button>

      {#if onToggleZoomLock}
        <button
          type="button"
          onclick={onToggleZoomLock}
          class={cn(buttonClass, zoomLocked && activeButtonClass)}
          aria-label={zoomLocked
            ? 'Unlock zoom across photos'
            : 'Lock zoom across photos'}
          aria-pressed={zoomLocked}
          title={zoomLocked
            ? 'Zoom locked across photos — click to unlock'
            : 'Keep zoom and pan when stepping through photos'}
        >
          {#if zoomLocked}
            <Lock size={15} />
          {:else}
            <LockOpen size={15} />
          {/if}
        </button>
      {/if}

      {#if zoomScale > 1.0}
        <button
          type="button"
          onclick={onResetZoom}
          class="inline-flex h-7 items-center gap-1 rounded-sm px-2 text-xs font-medium text-[var(--lx-fg)] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label="Reset zoom"
          title="Reset zoom"
          in:fade={{ duration: 150 }}
        >
          <RotateCcw size={13} />
          <span>Reset</span>
        </button>
      {/if}

      <button
        type="button"
        onclick={onToggleInfo}
        class={cn(buttonClass, showInfo && activeButtonClass)}
        aria-label="Toggle info panel (I)"
        aria-pressed={showInfo}
        title="Toggle info panel (I)"
      >
        <Info size={15} />
      </button>

      {#if onStartSlideshow}
        <div class="relative" bind:this={menuRoot}>
          <button
            type="button"
            bind:this={triggerBtn}
            onclick={() => (overflowOpen = !overflowOpen)}
            class={buttonClass}
            aria-label={t('viewer.moreActions')}
            title={t('viewer.moreActions')}
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
          >
            <MoreHorizontal size={16} />
          </button>

          {#if overflowOpen}
            <div
              role="menu"
              class="absolute bottom-full right-0 z-30 mb-2 min-w-44 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
            >
              <button
                type="button"
                role="menuitem"
                bind:this={menuItemBtn}
                class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                onclick={() => {
                  overflowOpen = false;
                  onStartSlideshow?.();
                }}
              >
                <Play size={14} class="fill-current" />
                {t('viewer.startSlideshow')}
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </div>
</div>

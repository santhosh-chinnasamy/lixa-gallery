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
  import Contrast from '@lucide/svelte/icons/contrast';
  import Play from '@lucide/svelte/icons/play';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import { t } from '$lib/i18n';
  import X from '@lucide/svelte/icons/x';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import Star from '@lucide/svelte/icons/star';
  import Layers from '@lucide/svelte/icons/layers';
  import Copy from '@lucide/svelte/icons/copy';
  import Shield from '@lucide/svelte/icons/shield';
  import type { CompareMode } from '$lib/compareModel';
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
    showClipping = false,
    onToggleClipping = undefined,
    onStartSlideshow,
    showUI = true,
    stackContext = null,
    onOpenCompareMode = undefined,
    onPickStackWinnerFromHud = undefined,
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
    showClipping?: boolean;
    onToggleClipping?: (() => void) | undefined;
    onStartSlideshow?: () => void;
    showUI?: boolean;
    stackContext?: {
      kind: 'burst' | 'duplicate' | 'bracket';
      position: number;
      total: number;
    } | null;
    onOpenCompareMode?: ((mode: CompareMode) => void) | undefined;
    onPickStackWinnerFromHud?: (() => void) | undefined;
  } = $props();

  const buttonClass =
    'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] disabled:pointer-events-none disabled:opacity-40';
  const activeButtonClass =
    'bg-accent text-[var(--lx-fg)] hover:bg-accent hover:text-[var(--lx-fg)]';

  let overflowOpen = $state(false);
  let menuRoot = $state<HTMLElement | null>(null);
  let triggerBtn = $state<HTMLButtonElement | null>(null);
  let menuItemBtn = $state<HTMLButtonElement | null>(null);
  let stackMenuOpen = $state(false);
  let stackMenuRoot = $state<HTMLElement | null>(null);

  const isBracketStack = $derived(stackContext?.kind === 'bracket');
  const stackLabel = $derived.by(() => {
    if (!stackContext) return '';
    if (stackContext.kind === 'bracket') {
      return t('viewer.stackExposure', { total: stackContext.total });
    }
    if (stackContext.kind === 'duplicate') {
      return t('viewer.stackDuplicate', {
        position: stackContext.position,
        total: stackContext.total,
      });
    }
    return t('viewer.stackBurst', {
      position: stackContext.position,
      total: stackContext.total,
    });
  });

  function handleOverflowKeydown(event: KeyboardEvent) {
    if (stackMenuOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      stackMenuOpen = false;
      return;
    }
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
    if (stackMenuOpen) {
      const stackTarget = event.target;
      if (
        stackTarget instanceof Node &&
        !stackMenuRoot?.contains(stackTarget)
      ) {
        stackMenuOpen = false;
      }
    }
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
    if (!showUI && stackMenuOpen) {
      stackMenuOpen = false;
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

      {#if stackContext && stackContext.total > 1}
        <div class="relative" bind:this={stackMenuRoot}>
          <button
            type="button"
            class="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-sm px-1.5 text-xs font-medium text-[var(--lx-fg)] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
            aria-haspopup="menu"
            aria-expanded={stackMenuOpen}
            aria-label={t('viewer.stackActions')}
            title={t('viewer.stackActions')}
            onclick={() => (stackMenuOpen = !stackMenuOpen)}
          >
            {#if stackContext.kind === 'bracket'}
              <Shield size={13} aria-hidden="true" class="shrink-0" />
            {:else if stackContext.kind === 'duplicate'}
              <Copy size={13} aria-hidden="true" class="shrink-0" />
            {:else}
              <Layers size={13} aria-hidden="true" class="shrink-0" />
            {/if}
            <span class="tabular-nums">{stackLabel}</span>
          </button>

          {#if stackMenuOpen}
            <div
              role="menu"
              aria-label={t('viewer.stackActions')}
              class="absolute bottom-full left-0 z-30 mb-2 min-w-52 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
            >
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center gap-2 whitespace-nowrap rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
                onclick={() => {
                  stackMenuOpen = false;
                  onOpenCompareMode?.('compare');
                }}
              >
                <span class="flex-1">{t('compare.modeCompare')}</span>
                <span class="text-[11px] tabular-nums text-muted-foreground"
                  >C</span
                >
              </button>
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center gap-2 whitespace-nowrap rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
                onclick={() => {
                  stackMenuOpen = false;
                  onOpenCompareMode?.('duel');
                }}
              >
                <span class="flex-1">{t('compare.modeDuel')}</span>
                <span class="text-[11px] tabular-nums text-muted-foreground"
                  >D</span
                >
              </button>
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center gap-2 whitespace-nowrap rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
                onclick={() => {
                  stackMenuOpen = false;
                  onOpenCompareMode?.('fourup');
                }}
              >
                <span class="flex-1">{t('compare.modeFourUp')}</span>
                <span class="text-[11px] tabular-nums text-muted-foreground"
                  >Q</span
                >
              </button>
              <div class="my-1 h-px bg-border" role="separator"></div>
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center gap-2 whitespace-nowrap rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] disabled:cursor-not-allowed disabled:opacity-40"
                disabled={isBracketStack}
                title={isBracketStack
                  ? t('grouping.bracketProtected')
                  : t('compare.rejectRestTitle')}
                onclick={() => {
                  stackMenuOpen = false;
                  onPickStackWinnerFromHud?.();
                }}
              >
                <span class="flex-1">{t('compare.rejectRest')}</span>
                <span class="text-[11px] tabular-nums text-muted-foreground"
                  >Shift+P</span
                >
              </button>
            </div>
          {/if}
        </div>
      {/if}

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

      {#if onToggleClipping}
        <button
          type="button"
          onclick={onToggleClipping}
          class={cn(buttonClass, showClipping && activeButtonClass)}
          aria-label={t('viewer.clipping')}
          aria-pressed={showClipping}
          title={t('viewer.clipping')}
        >
          <Contrast size={15} />
        </button>
      {/if}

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

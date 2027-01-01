<script lang="ts">
  import { untrack } from 'svelte';
  import Flag from '@lucide/svelte/icons/flag';
  import ImageOff from '@lucide/svelte/icons/image-off';
  import Star from '@lucide/svelte/icons/star';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import X from '@lucide/svelte/icons/x';
  import {
    formatCompactSize,
    normalizedPanToOffset,
    offsetToNormalizedPan,
    zoomPanTowardPoint,
    type NormalizedPan,
  } from '$lib/compareModel';
  import { gridThumbUrl } from '$lib/gridThumbUrl';
  import { t } from '$lib/i18n';
  import { immediateViewerSrc, resolveViewerSrc } from '$lib/photoView';
  import {
    clampPanOffsets,
    fitScaleFor,
    scaleForOneToOne,
    zoomLabel,
  } from '$lib/viewerZoom';
  import type { CullAction, CullFlag } from '$lib/cull';
  import { cullFlags } from '../stores/galleryStore';
  import { labelSwatchClass, photoMarks } from '../stores/photoMarksStore';
  import type { PhotoMetadata } from '../types/photo';

  let {
    photo,
    slotLabel = undefined,
    focused = false,
    compact = false,
    allowZoom = true,
    zoomScale = 1,
    normalizedPan = { x: 0, y: 0 },
    onFocus,
    onOpenLoupe = undefined,
    onPick,
    onReject,
    onUnflag,
    onZoomChange = undefined,
    onPanChange = undefined,
  }: {
    photo: PhotoMetadata;
    slotLabel?: string;
    focused?: boolean;
    compact?: boolean;
    allowZoom?: boolean;
    zoomScale?: number;
    normalizedPan?: NormalizedPan;
    onFocus: () => void;
    onOpenLoupe?: (() => void) | undefined;
    onPick: () => void;
    onReject: () => void;
    onUnflag: () => void;
    onZoomChange?:
      | ((scale: number, isOneToOneTarget?: boolean) => void)
      | undefined;
    onPanChange?: ((pan: NormalizedPan) => void) | undefined;
  } = $props();

  let paneEl = $state<HTMLDivElement | null>(null);
  let stageEl = $state<HTMLDivElement | null>(null);
  let boxW = $state(0);
  let boxH = $state(0);
  let naturalW = $state(0);
  let naturalH = $state(0);
  let imageSrc = $state<string | null>(null);
  let imageLoaded = $state(false);
  let imageError = $state(false);

  let dragging = $state(false);
  let pointerRelX = $state(0);
  let pointerRelY = $state(0);
  let dragPointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartOffsetX = 0;
  let dragStartOffsetY = 0;

  const flag = $derived<CullFlag>($cullFlags.get(photo.path) ?? 'unflagged');
  const marks = $derived($photoMarks.get(photo.path));
  const isPicked = $derived(flag === 'picked');
  const isRejected = $derived(flag === 'rejected');
  const fileName = $derived(photo.metadata.name);
  const unreadableReason = $derived(photo.unreadable_reason?.trim() || null);
  const fallbackSrc = $derived(gridThumbUrl(photo));
  const pairSize = $derived(
    formatCompactSize(photo.metadata.size + (photo.sidecar_size ?? 0)),
  );

  $effect(() => {
    const path = photo.path;
    const reason = photo.unreadable_reason?.trim() || null;

    if (reason) {
      imageSrc = null;
      imageLoaded = false;
      imageError = false;
      naturalW = 0;
      naturalH = 0;
      return;
    }

    let cancelled = false;
    const immediate = immediateViewerSrc(photo);
    if (immediate) {
      const previous = untrack(() => imageSrc);
      if (previous !== immediate) {
        imageSrc = immediate;
        imageLoaded = false;
        imageError = false;
        naturalW = 0;
        naturalH = 0;
      }
      return () => {
        cancelled = true;
      };
    }

    imageSrc = null;
    imageLoaded = false;
    imageError = false;
    naturalW = 0;
    naturalH = 0;
    void resolveViewerSrc(photo).then((resolved) => {
      if (cancelled || photo.path !== path) return;
      if (!resolved) {
        imageError = true;
        return;
      }
      imageSrc = resolved;
    });

    return () => {
      cancelled = true;
    };
  });

  const fitScale = $derived(fitScaleFor(naturalW, naturalH, boxW, boxH));
  const renderedW = $derived(naturalW * fitScale);
  const renderedH = $derived(naturalH * fitScale);
  const oneToOneScale = $derived(
    scaleForOneToOne(naturalW, naturalH, boxW, boxH),
  );
  const maxZoom = $derived(Math.min(16, Math.max(5, oneToOneScale)));
  const effectiveScale = $derived(allowZoom ? zoomScale : 1);
  const panOffset = $derived(
    normalizedPanToOffset(
      normalizedPan,
      renderedW,
      renderedH,
      effectiveScale,
      boxW,
      boxH,
    ),
  );
  const isZoomed = $derived(allowZoom && effectiveScale > 1.001);
  const zoomReadout = $derived(
    allowZoom
      ? zoomLabel(effectiveScale, naturalW, naturalH, boxW, boxH)
      : t('toolbar.fit'),
  );
  const imageTransform = $derived(
    isZoomed
      ? `translate3d(${panOffset.offsetX}px, ${panOffset.offsetY}px, 0) scale(${effectiveScale})`
      : 'translate3d(0px, 0px, 0) scale(1)',
  );
  const exifSummary = $derived.by(() => {
    const exif = photo.exif;
    const parts: string[] = [];
    if (exif?.shutter) parts.push(exif.shutter);
    if (exif?.aperture) parts.push(exif.aperture);
    if (typeof exif?.iso === 'number' && Number.isFinite(exif.iso)) {
      parts.push(`ISO ${exif.iso}`);
    }
    if (
      typeof exif?.exposure_bias_ev === 'number' &&
      Number.isFinite(exif.exposure_bias_ev)
    ) {
      const bias = exif.exposure_bias_ev;
      const formatted = Math.abs(bias).toFixed(1);
      const value =
        Number(formatted) === 0
          ? formatted
          : `${bias < 0 ? '\u2212' : '+'}${formatted}`;
      parts.push(`${value} EV`);
    }
    return parts.length > 0 ? parts.join(' · ') : t('compare.noExif');
  });

  function handleImageLoad(event: Event) {
    const img = event.currentTarget as HTMLImageElement;
    naturalW = img.naturalWidth;
    naturalH = img.naturalHeight;
    imageLoaded = true;
    imageError = false;
  }

  function handleImageError() {
    imageError = true;
    imageLoaded = false;
  }

  export function focusPane() {
    paneEl?.focus();
  }

  function pointerRelFromEvent(event: { clientX: number; clientY: number }): {
    relX: number;
    relY: number;
  } {
    const el = stageEl;
    if (!el) return { relX: pointerRelX, relY: pointerRelY };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { relX: pointerRelX, relY: pointerRelY };
    }
    return {
      relX: event.clientX - (rect.left + rect.width / 2),
      relY: event.clientY - (rect.top + rect.height / 2),
    };
  }

  function updatePointerFromClient(clientX: number, clientY: number) {
    const { relX, relY } = pointerRelFromEvent({ clientX, clientY });
    pointerRelX = relX;
    pointerRelY = relY;
  }

  function applyZoom(
    targetScale: number,
    isOneToOne: boolean,
    relX: number,
    relY: number,
  ) {
    if (targetScale <= 1.001) {
      onZoomChange?.(1);
      onPanChange?.({ x: 0, y: 0 });
      return;
    }
    const nextPan = zoomPanTowardPoint(
      effectiveScale,
      targetScale,
      normalizedPan,
      renderedW,
      renderedH,
      boxW,
      boxH,
      relX,
      relY,
    );
    onZoomChange?.(targetScale, isOneToOne);
    onPanChange?.(nextPan);
  }

  export function toggleOneToOne() {
    if (!allowZoom) return;
    if (effectiveScale > 1.001) {
      applyZoom(1, false, pointerRelX, pointerRelY);
      return;
    }
    if (oneToOneScale <= 1.001) return;
    applyZoom(oneToOneScale, true, pointerRelX, pointerRelY);
  }

  function handleDoubleClick(event: MouseEvent) {
    if (!allowZoom) {
      event.preventDefault();
      onOpenLoupe?.();
      return;
    }
    event.preventDefault();
    updatePointerFromClient(event.clientX, event.clientY);
    toggleOneToOne();
  }

  function handleWheel(event: WheelEvent) {
    if (!allowZoom) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
    const next = Math.max(1, Math.min(maxZoom, effectiveScale * factor));
    if (Math.abs(next - effectiveScale) < 0.0001) return;
    const { relX, relY } = pointerRelFromEvent(event);
    pointerRelX = relX;
    pointerRelY = relY;
    applyZoom(next, Math.abs(next - oneToOneScale) < 0.01, relX, relY);
  }

  function handlePointerLeave() {
    pointerRelX = 0;
    pointerRelY = 0;
  }

  function handlePointerDown(event: PointerEvent) {
    if (!isZoomed || event.button !== 0) return;
    dragging = true;
    dragPointerId = event.pointerId;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    const current = normalizedPanToOffset(
      normalizedPan,
      renderedW,
      renderedH,
      effectiveScale,
      boxW,
      boxH,
    );
    dragStartOffsetX = current.offsetX;
    dragStartOffsetY = current.offsetY;
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; moves still track via the stage.
    }
  }

  function handlePointerMove(event: PointerEvent) {
    updatePointerFromClient(event.clientX, event.clientY);
    if (!dragging || event.pointerId !== dragPointerId) return;
    const dx = event.clientX - dragStartX;
    const dy = event.clientY - dragStartY;
    const bounded = clampPanOffsets(
      dragStartOffsetX + dx,
      dragStartOffsetY + dy,
      renderedW,
      renderedH,
      effectiveScale,
      boxW,
      boxH,
    );
    const nextPan = offsetToNormalizedPan(
      bounded.offsetX,
      bounded.offsetY,
      renderedW,
      renderedH,
      effectiveScale,
      boxW,
      boxH,
    );
    onPanChange?.(nextPan);
  }

  function endDrag(event: PointerEvent) {
    if (!dragging) return;
    if (dragPointerId !== null) {
      try {
        (event.currentTarget as HTMLElement).releasePointerCapture(
          dragPointerId,
        );
      } catch {
        // Already released.
      }
    }
    dragging = false;
    dragPointerId = null;
  }

  function handleActionClick(event: MouseEvent, action: CullAction) {
    event.stopPropagation();
    paneEl?.focus();
    if (action === 'pick') onPick();
    else if (action === 'reject') onReject();
    else onUnflag();
  }

  function stopDoubleClick(event: MouseEvent) {
    event.stopPropagation();
  }

  function actionButtonClass(
    active: boolean,
    variant: 'pick' | 'reject' | 'unflag',
  ): string {
    const base =
      'inline-flex h-7 items-center justify-center gap-1 rounded border text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lx-accent)]';
    const size = compact ? 'w-7 px-0' : 'px-2';
    const activeClass =
      variant === 'pick'
        ? 'border-[var(--lx-pick)] bg-[var(--lx-pick)] text-[var(--lx-pick-fg)] hover:bg-[var(--lx-pick)] hover:text-[var(--lx-pick-fg)]'
        : 'border-foreground/30 bg-accent text-foreground';
    const inactiveClass =
      'border-border bg-background text-foreground hover:bg-accent';
    return `${base} ${size} ${active ? activeClass : inactiveClass}`;
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  bind:this={paneEl}
  tabindex="-1"
  role="group"
  aria-label={slotLabel ?? fileName}
  class={`relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border bg-card outline-none ${
    focused
      ? 'border-[var(--lx-accent)] ring-2 ring-[var(--lx-accent)]'
      : 'border-border'
  }`}
  onclick={() => onFocus()}
>
  <div
    class="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card/95 px-2.5 py-1.5 text-xs"
  >
    <div class="flex min-w-0 items-center gap-1.5">
      {#if slotLabel}
        <span
          class="shrink-0 rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
        >
          {slotLabel}
        </span>
      {/if}
      <span
        class={`truncate font-medium ${
          isRejected ? 'text-muted-foreground line-through' : 'text-foreground'
        }`}
        title={fileName}
      >
        {fileName}
      </span>
      <span class="shrink-0 tabular-nums text-muted-foreground">
        {pairSize}
      </span>
    </div>

    <div class="flex shrink-0 items-center gap-1.5">
      <span
        class="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground"
      >
        {zoomReadout}
      </span>

      {#if marks && ((marks.rating ?? 0) > 0 || marks.label)}
        <span
          class="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
        >
          {#if marks.label}
            <span
              class={`h-2 w-2 rounded-full ${labelSwatchClass(marks.label)}`}
              aria-hidden="true"
            ></span>
          {/if}
          {#if (marks.rating ?? 0) > 0}
            <Star size={10} class="fill-current" aria-hidden="true" />
            <span class="tabular-nums">{marks.rating}</span>
          {/if}
        </span>
      {/if}

      {#if isPicked}
        <span
          class="inline-flex items-center gap-1 rounded bg-[var(--lx-pick)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--lx-pick-fg)]"
          aria-label={t('common.picked')}
        >
          <Flag size={11} class="fill-current" aria-hidden="true" />
          {#if !compact}
            <span>{t('common.picked')}</span>
          {/if}
        </span>
      {:else if isRejected}
        <span
          class="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
          aria-label={t('common.rejected')}
        >
          <X size={11} aria-hidden="true" />
          {#if !compact}
            <span>{t('common.rejected')}</span>
          {/if}
        </span>
      {/if}
    </div>
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    bind:this={stageEl}
    bind:clientWidth={boxW}
    bind:clientHeight={boxH}
    class={`relative flex min-h-0 flex-1 select-none items-center justify-center overflow-hidden bg-[var(--lx-bg-well)] ${
      isZoomed
        ? dragging
          ? 'cursor-grabbing touch-none'
          : 'cursor-grab touch-none'
        : 'cursor-default'
    }`}
    onwheel={handleWheel}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={endDrag}
    onpointercancel={endDrag}
    onpointerleave={handlePointerLeave}
    ondblclick={handleDoubleClick}
  >
    {#if unreadableReason}
      <div
        class="flex flex-col items-center justify-center gap-1.5 p-4 text-center text-muted-foreground"
      >
        <ImageOff size={22} aria-hidden="true" />
        <div class="text-xs font-medium">{t('grid.unreadable')}</div>
        <div class="max-w-full truncate text-[11px]">{fileName}</div>
      </div>
    {:else}
      {#if fallbackSrc && (!imageLoaded || imageError)}
        <img
          src={fallbackSrc}
          alt=""
          aria-hidden="true"
          class={`pointer-events-none absolute inset-0 h-full w-full object-contain transition-opacity duration-150 ${
            imageError ? 'opacity-30' : 'opacity-40 blur-sm'
          }`}
        />
      {/if}

      {#if imageSrc}
        <img
          src={imageSrc}
          alt={fileName}
          draggable="false"
          class={`relative z-10 h-full w-full object-contain transition-opacity duration-150 ${
            imageLoaded
              ? isRejected
                ? 'opacity-[0.42]'
                : 'opacity-100'
              : 'opacity-0'
          }`}
          style={`transform: ${imageTransform}; transform-origin: center center; transition: ${
            dragging ? 'none' : 'transform 150ms ease-out'
          };`}
          onload={handleImageLoad}
          onerror={handleImageError}
        />
      {/if}

      {#if imageError && !fallbackSrc}
        <div
          class="flex flex-col items-center justify-center gap-1.5 p-4 text-center text-muted-foreground"
        >
          <ImageOff size={22} aria-hidden="true" />
          <div class="text-xs font-medium">
            {t('viewer.failedToLoadImage')}
          </div>
          <div class="max-w-full truncate text-[11px]">{fileName}</div>
        </div>
      {/if}
    {/if}
  </div>

  <div
    class="flex h-8 shrink-0 items-center justify-between gap-2 border-t border-border bg-card/95 px-2"
  >
    {#if !compact}
      <div class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
        {exifSummary}
      </div>
    {:else}
      <div class="flex-1"></div>
    {/if}

    <div class="flex shrink-0 items-center gap-1">
      <button
        type="button"
        class={actionButtonClass(isPicked, 'pick')}
        aria-label={t('viewer.pick')}
        aria-pressed={isPicked}
        title={t('viewer.pick')}
        onclick={(event) => handleActionClick(event, 'pick')}
        ondblclick={stopDoubleClick}
      >
        <Flag
          size={13}
          class={isPicked ? 'fill-current' : ''}
          aria-hidden="true"
        />
        {#if !compact}
          <span>{t('viewer.pick')}</span>
        {/if}
      </button>

      <button
        type="button"
        class={actionButtonClass(isRejected, 'reject')}
        aria-label={t('viewer.reject')}
        aria-pressed={isRejected}
        title={t('viewer.reject')}
        onclick={(event) => handleActionClick(event, 'reject')}
        ondblclick={stopDoubleClick}
      >
        <X size={13} aria-hidden="true" />
        {#if !compact}
          <span>{t('viewer.reject')}</span>
        {/if}
      </button>

      <button
        type="button"
        class={actionButtonClass(flag === 'unflagged', 'unflag')}
        aria-label={t('viewer.unflag')}
        aria-pressed={flag === 'unflagged'}
        title={t('viewer.unflag')}
        onclick={(event) => handleActionClick(event, 'unflag')}
        ondblclick={stopDoubleClick}
      >
        <Undo2 size={13} aria-hidden="true" />
        {#if !compact}
          <span>{t('viewer.unflag')}</span>
        {/if}
      </button>
    </div>
  </div>
</div>

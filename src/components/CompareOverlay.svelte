<script lang="ts">
  import { tick } from 'svelte';
  import { get } from 'svelte/store';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Flag from '@lucide/svelte/icons/flag';
  import ImageOff from '@lucide/svelte/icons/image-off';
  import Link2 from '@lucide/svelte/icons/link-2';
  import X from '@lucide/svelte/icons/x';
  import {
    buildCompareDelta,
    buildFourUpPage,
    nextSlotIndex,
    type CompareMode,
    type NormalizedPan,
  } from '$lib/compareModel';
  import { gridThumbUrl } from '$lib/gridThumbUrl';
  import { t, tp } from '$lib/i18n';
  import type { PhotoGroup } from '$lib/photoGroups';
  import {
    isTextEntry,
    setShortcutLayer,
    shortcutHelpOpen,
    shortcutMatches,
  } from '$lib/shortcuts';
  import type { CullAction } from '$lib/cull';
  import type { CullFlagChange } from '$lib/cullHistory';
  import { cullFlags } from '../stores/galleryStore';
  import { toasts } from '../stores/toastStore';
  import type { PhotoMetadata } from '../types/photo';
  import ComparePane from './ComparePane.svelte';

  let {
    open = $bindable(false),
    mode = $bindable<CompareMode>('compare'),
    photos = [],
    group = null,
    initialLeftIndex = 0,
    initialRightIndex = 1,
    onClose,
    onOpenLoupe = undefined,
    onPickStackWinner = undefined,
  }: {
    open: boolean;
    mode: CompareMode;
    photos: PhotoMetadata[];
    group?: PhotoGroup | null;
    initialLeftIndex?: number;
    initialRightIndex?: number;
    onClose: () => void;
    onOpenLoupe?: ((photo: PhotoMetadata) => void) | undefined;
    onPickStackWinner?:
      | ((photo: PhotoMetadata) => { text: string } | null)
      | undefined;
  } = $props();

  type Slot = 'left' | 'right';

  let leftIndex = $state(0);
  let rightIndex = $state(1);
  let focusedSlot = $state<Slot>('left');
  let focusedFourUp = $state(0);
  let fourUpPageIndex = $state(0);
  let syncZoom = $state(true);
  let zoomA = $state(1);
  let zoomB = $state(1);
  let panA = $state<NormalizedPan>({ x: 0, y: 0 });
  let panB = $state<NormalizedPan>({ x: 0, y: 0 });
  let paneARef = $state<{
    focusPane: () => void;
    toggleOneToOne: () => void;
  } | null>(null);
  let paneBRef = $state<{
    focusPane: () => void;
    toggleOneToOne: () => void;
  } | null>(null);

  const modeOptions: { value: CompareMode; label: string }[] = [
    { value: 'compare', label: t('compare.modeCompare') },
    { value: 'duel', label: t('compare.modeDuel') },
    { value: 'fourup', label: t('compare.modeFourUp') },
  ];

  const topButtonClass =
    'inline-flex h-7 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lx-accent)] disabled:pointer-events-none disabled:opacity-40';
  const iconButtonClass =
    'inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-background text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lx-accent)] disabled:pointer-events-none disabled:opacity-40';

  const leftPhoto = $derived(photos[leftIndex] ?? photos[0] ?? null);
  const rightPhoto = $derived(photos[rightIndex] ?? photos[0] ?? null);
  const fourUpPage = $derived(buildFourUpPage(photos, fourUpPageIndex));
  const focusedPhoto = $derived.by(() => {
    if (mode === 'fourup') {
      return fourUpPage.page[focusedFourUp] ?? null;
    }
    if (mode === 'compare' || mode === 'duel') {
      return focusedSlot === 'left' ? leftPhoto : rightPhoto;
    }
    return null;
  });
  const focusedZoom = $derived(focusedSlot === 'left' ? zoomA : zoomB);
  const modeLabel = $derived(
    mode === 'compare'
      ? t('compare.modeCompare')
      : mode === 'duel'
        ? t('compare.modeDuel')
        : t('compare.modeFourUp'),
  );
  const delta = $derived(
    leftPhoto && rightPhoto ? buildCompareDelta(leftPhoto, rightPhoto) : null,
  );
  const deltaParts = $derived.by(() => {
    if (!delta) return [];
    return [
      delta.timeDeltaLabel,
      delta.evDeltaLabel,
      delta.sizeDeltaLabel,
    ].filter((label): label is string => label !== null);
  });
  const groupLabel = $derived.by(() => {
    if (!group || group.members.length <= 1) return null;
    if (group.kind === 'bracket') {
      return t('grouping.bracketBadge', { count: group.members.length });
    }
    if (group.kind === 'duplicate') {
      return `${t('grouping.modeDuplicates')} · ${group.members.length}`;
    }
    return `${t('grouping.modeBursts')} · ${group.members.length}`;
  });
  const rejectRestDisabled = $derived(group?.kind === 'bracket');
  const rejectRestTitle = $derived(
    rejectRestDisabled
      ? t('grouping.bracketProtected')
      : t('compare.rejectRestTitle'),
  );

  let wasOpen = false;

  $effect(() => {
    if (!open) return;
    setShortcutLayer('compare', true);
    return () => setShortcutLayer('compare', false);
  });

  $effect(() => {
    const isOpen = open;
    if (isOpen && !wasOpen) {
      const maxIndex = Math.max(0, photos.length - 1);
      leftIndex = clampIndex(initialLeftIndex, maxIndex);
      rightIndex = clampIndex(initialRightIndex, maxIndex);
      focusedSlot = 'left';
      focusedFourUp = 0;
      fourUpPageIndex = 0;
      syncZoom = true;
      zoomA = 1;
      zoomB = 1;
      panA = { x: 0, y: 0 };
      panB = { x: 0, y: 0 };
    }
    wasOpen = isOpen;
  });

  $effect(() => {
    if (!open) return;
    const lastIndex = Math.max(0, photos.length - 1);
    if (leftIndex > lastIndex) leftIndex = lastIndex;
    if (rightIndex > lastIndex) rightIndex = lastIndex;
    const pageCount = Math.max(1, Math.ceil(photos.length / 4));
    if (fourUpPageIndex > pageCount - 1) fourUpPageIndex = pageCount - 1;
    if (fourUpPageIndex < 0) fourUpPageIndex = 0;
    const maxFocus = Math.max(0, fourUpPage.page.length - 1);
    if (focusedFourUp > maxFocus) focusedFourUp = maxFocus;
    if (focusedFourUp < 0) focusedFourUp = 0;
  });

  function clampIndex(value: number, max: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(max, Math.trunc(value)));
  }

  function clampPan(pan: NormalizedPan): NormalizedPan {
    return {
      x: Math.max(-1, Math.min(1, pan.x)),
      y: Math.max(-1, Math.min(1, pan.y)),
    };
  }

  function resetZoomPan() {
    zoomA = 1;
    zoomB = 1;
    panA = { x: 0, y: 0 };
    panB = { x: 0, y: 0 };
  }

  function closeOverlay() {
    open = false;
    onClose();
  }

  function consume(event: KeyboardEvent) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function markPhoto(photo: PhotoMetadata | null, action: CullAction) {
    if (!photo) return;
    void cullFlags.apply(photo.path, action, { toggle: true });
  }

  function handleZoomChange(
    slot: Slot,
    scale: number,
    _isOneToOneTarget?: boolean,
  ) {
    const next = Math.max(1, scale);
    if (syncZoom) {
      zoomA = next;
      zoomB = next;
      if (next <= 1.001) {
        panA = { x: 0, y: 0 };
        panB = { x: 0, y: 0 };
      }
      return;
    }
    if (slot === 'left') {
      zoomA = next;
      if (next <= 1.001) panA = { x: 0, y: 0 };
    } else {
      zoomB = next;
      if (next <= 1.001) panB = { x: 0, y: 0 };
    }
  }

  function handlePanChange(slot: Slot, pan: NormalizedPan) {
    const next = clampPan(pan);
    if (syncZoom) {
      panA = { ...next };
      panB = { ...next };
      return;
    }
    if (slot === 'left') panA = { ...next };
    else panB = { ...next };
  }

  function toggleSyncZoom() {
    const next = !syncZoom;
    syncZoom = next;
    if (next) {
      const zoom = focusedSlot === 'left' ? zoomA : zoomB;
      const pan = focusedSlot === 'left' ? panA : panB;
      zoomA = zoom;
      zoomB = zoom;
      panA = { ...pan };
      panB = { ...pan };
    }
  }

  function toggleFocusedOneToOne() {
    if (focusedSlot === 'left') paneARef?.toggleOneToOne();
    else paneBRef?.toggleOneToOne();
  }

  function panFocused(dx: number, dy: number) {
    const current = focusedSlot === 'left' ? panA : panB;
    handlePanChange(focusedSlot, {
      x: current.x + dx,
      y: current.y + dy,
    });
  }

  function stepFocusedSlot(direction: number) {
    if (photos.length === 0) return;
    if (focusedSlot === 'left') {
      leftIndex = nextSlotIndex(
        leftIndex,
        rightIndex,
        direction,
        photos.length,
      );
    } else {
      rightIndex = nextSlotIndex(
        rightIndex,
        leftIndex,
        direction,
        photos.length,
      );
    }
  }

  function moveFourUp(key: string) {
    const count = fourUpPage.page.length;
    if (count === 0) return;
    if (key === 'ArrowLeft') {
      if (focusedFourUp % 2 === 1) focusedFourUp -= 1;
    } else if (key === 'ArrowRight') {
      if (focusedFourUp % 2 === 0 && focusedFourUp + 1 < count) {
        focusedFourUp += 1;
      }
    } else if (key === 'ArrowUp') {
      if (focusedFourUp >= 2) focusedFourUp -= 2;
    } else if (key === 'ArrowDown') {
      if (focusedFourUp + 2 < count) focusedFourUp += 2;
    }
  }

  function changeFourUpPage(nextPage: number) {
    const pageCount = Math.max(1, Math.ceil(photos.length / 4));
    fourUpPageIndex = Math.max(0, Math.min(pageCount - 1, nextPage));
    focusedFourUp = 0;
  }

  function selectFilmstripFrame(index: number) {
    if (index < 0 || index >= photos.length) return;
    if (focusedSlot === 'left') {
      if (leftIndex === index) return;
      if (rightIndex === index) {
        const previousLeft = leftIndex;
        leftIndex = rightIndex;
        rightIndex = previousLeft;
        return;
      }
      leftIndex = index;
      return;
    }
    if (rightIndex === index) return;
    if (leftIndex === index) {
      const previousRight = rightIndex;
      rightIndex = leftIndex;
      leftIndex = previousRight;
      return;
    }
    rightIndex = index;
  }

  function setBothFlags(action: 'pick' | 'reject') {
    if (!leftPhoto || !rightPhoto) return;
    const target = action === 'pick' ? 'picked' : 'rejected';
    const changes: CullFlagChange[] = [];
    const seen = new Set<string>();
    for (const photo of [leftPhoto, rightPhoto]) {
      if (seen.has(photo.path)) continue;
      seen.add(photo.path);
      const previous = $cullFlags.get(photo.path) ?? 'unflagged';
      if (previous !== target) {
        changes.push({ path: photo.path, previous, next: target });
      }
    }
    if (changes.length === 0) return;
    cullFlags.applyChanges(
      changes,
      action === 'pick' ? t('compare.pickBoth') : t('compare.rejectBoth'),
    );
  }

  function handleRejectRestClick() {
    const photo = focusedPhoto;
    if (!photo || !onPickStackWinner || !group || group.members.length <= 1) {
      return;
    }
    if (group.kind === 'bracket') return;
    if (!group.members.some((member) => member.path === photo.path)) return;
    onPickStackWinner(photo);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (
      !open ||
      isTextEntry(event.target) ||
      get(shortcutHelpOpen) ||
      event.defaultPrevented
    ) {
      return;
    }

    const lowerKey = event.key.toLowerCase();
    if (
      lowerKey === 'z' &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    ) {
      return;
    }
    if ((event.metaKey || event.ctrlKey) && lowerKey === 'y') return;

    if (shortcutMatches(event, 'close')) {
      consume(event);
      if (mode !== 'fourup' && (zoomA > 1.001 || zoomB > 1.001)) {
        resetZoomPan();
      } else {
        closeOverlay();
      }
      return;
    }

    if (shortcutMatches(event, 'compare')) {
      consume(event);
      if (mode === 'compare') closeOverlay();
      else mode = 'compare';
      return;
    }
    if (shortcutMatches(event, 'burst-duel')) {
      consume(event);
      if (mode === 'duel') closeOverlay();
      else mode = 'duel';
      return;
    }
    if (shortcutMatches(event, 'four-up')) {
      consume(event);
      if (mode === 'fourup') closeOverlay();
      else mode = 'fourup';
      return;
    }

    if (
      event.key === 'Tab' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      if (mode === 'compare' || mode === 'duel') {
        consume(event);
        const nextSlot: Slot = focusedSlot === 'left' ? 'right' : 'left';
        focusedSlot = nextSlot;
        void tick().then(() => {
          if (nextSlot === 'left') paneARef?.focusPane();
          else paneBRef?.focusPane();
        });
        return;
      }
    }

    if (
      (mode === 'compare' || mode === 'duel') &&
      shortcutMatches(event, 'zoom-toggle')
    ) {
      consume(event);
      toggleFocusedOneToOne();
      return;
    }

    if (shortcutMatches(event, 'pick-stack-winner')) {
      consume(event);
      const photo = focusedPhoto;
      if (
        photo &&
        onPickStackWinner &&
        group &&
        group.members.length > 1 &&
        group.members.some((member) => member.path === photo.path)
      ) {
        if (group.kind === 'bracket') {
          toasts.show(t('grouping.bracketProtected'), undefined, 'info');
          return;
        }
        onPickStackWinner(photo);
      }
      return;
    }

    if (shortcutMatches(event, 'pick')) {
      consume(event);
      markPhoto(focusedPhoto, 'pick');
      return;
    }
    if (shortcutMatches(event, 'reject')) {
      consume(event);
      markPhoto(focusedPhoto, 'reject');
      return;
    }
    if (shortcutMatches(event, 'unflag')) {
      consume(event);
      markPhoto(focusedPhoto, 'unflag');
      return;
    }

    const isArrow =
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown';
    if (isArrow && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (mode === 'compare' || mode === 'duel') {
        consume(event);
        const focusedScale = focusedSlot === 'left' ? zoomA : zoomB;
        if (focusedScale > 1.001) {
          if (event.key === 'ArrowLeft') panFocused(-0.12, 0);
          else if (event.key === 'ArrowRight') panFocused(0.12, 0);
          else if (event.key === 'ArrowUp') panFocused(0, -0.12);
          else panFocused(0, 0.12);
        } else if (event.key === 'ArrowLeft') {
          stepFocusedSlot(-1);
        } else if (event.key === 'ArrowRight') {
          stepFocusedSlot(1);
        }
        return;
      }
      if (mode === 'fourup') {
        consume(event);
        moveFourUp(event.key);
        return;
      }
    }

    if (
      mode === 'fourup' &&
      event.key === 'Enter' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      consume(event);
      if (focusedPhoto) {
        onOpenLoupe?.(focusedPhoto);
        closeOverlay();
      }
    }
  }

  function filmstripButtonClass(photo: PhotoMetadata): string {
    const selected =
      leftPhoto?.path === photo.path || rightPhoto?.path === photo.path;
    return `group relative h-full w-20 shrink-0 overflow-hidden rounded border bg-[var(--lx-bg-well)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lx-accent)] ${
      selected
        ? 'border-[var(--lx-accent)]'
        : 'border-border hover:border-foreground/40'
    }`;
  }
</script>

<svelte:window onkeydowncapture={handleKeydown} />

{#if open}
  <div
    class="fixed inset-0 z-50 flex flex-col bg-background text-foreground"
    role="dialog"
    aria-modal="true"
    aria-label={modeLabel}
  >
    <div
      class="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5"
    >
      <div class="flex min-w-0 items-center gap-2">
        <div
          class="flex items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
          role="group"
          aria-label={t('toolbar.viewOptions')}
        >
          {#each modeOptions as option (option.value)}
            <button
              type="button"
              class={`h-7 rounded px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lx-accent)] ${
                mode === option.value
                  ? 'bg-background text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              aria-label={option.label}
              aria-pressed={mode === option.value}
              onclick={() => (mode = option.value)}
            >
              {option.label}
            </button>
          {/each}
        </div>

        {#if groupLabel}
          <span
            class="shrink-0 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
          >
            {groupLabel}
          </span>
        {/if}
      </div>

      {#if mode === 'compare' || mode === 'duel'}
        <div class="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            class={`${topButtonClass} ${
              syncZoom ? 'border-foreground/30 bg-accent text-foreground' : ''
            }`}
            aria-label={t('compare.syncZoom')}
            aria-pressed={syncZoom}
            title={t('compare.syncZoomTitle')}
            onclick={toggleSyncZoom}
          >
            <Link2 size={13} aria-hidden="true" />
            <span>{t('compare.syncZoom')}</span>
          </button>
          <button
            type="button"
            class={`${topButtonClass} ${
              focusedZoom > 1.001
                ? 'border-foreground/30 bg-accent text-foreground'
                : ''
            }`}
            aria-label={t('compare.zoomOneToOne')}
            aria-pressed={focusedZoom > 1.001}
            onclick={toggleFocusedOneToOne}
          >
            {t('compare.zoomOneToOne')}
          </button>
        </div>
      {/if}

      <div class="flex shrink-0 items-center gap-1.5">
        {#if group && group.members.length > 1}
          <button
            type="button"
            class={topButtonClass}
            disabled={rejectRestDisabled}
            aria-label={t('compare.rejectRest')}
            title={rejectRestTitle}
            onclick={handleRejectRestClick}
          >
            {t('compare.rejectRest')}
          </button>
        {/if}
        <button
          type="button"
          class={iconButtonClass}
          aria-label={t('compare.close')}
          title={t('compare.close')}
          onclick={closeOverlay}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>

    {#if photos.length < 2}
      <div
        class="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground"
      >
        {t('compare.needTwoPhotos')}
      </div>
    {:else if mode === 'compare'}
      <div class="grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 lg:grid-cols-2">
        {#if leftPhoto && rightPhoto}
          <ComparePane
            bind:this={paneARef}
            photo={leftPhoto}
            slotLabel={t('compare.paneA')}
            focused={focusedSlot === 'left'}
            allowZoom={true}
            zoomScale={zoomA}
            normalizedPan={panA}
            onFocus={() => (focusedSlot = 'left')}
            onPick={() => markPhoto(leftPhoto, 'pick')}
            onReject={() => markPhoto(leftPhoto, 'reject')}
            onUnflag={() => markPhoto(leftPhoto, 'unflag')}
            onZoomChange={(scale, isOneToOneTarget) =>
              handleZoomChange('left', scale, isOneToOneTarget)}
            onPanChange={(pan) => handlePanChange('left', pan)}
          />
          <ComparePane
            bind:this={paneBRef}
            photo={rightPhoto}
            slotLabel={t('compare.paneB')}
            focused={focusedSlot === 'right'}
            allowZoom={true}
            zoomScale={zoomB}
            normalizedPan={panB}
            onFocus={() => (focusedSlot = 'right')}
            onPick={() => markPhoto(rightPhoto, 'pick')}
            onReject={() => markPhoto(rightPhoto, 'reject')}
            onUnflag={() => markPhoto(rightPhoto, 'unflag')}
            onZoomChange={(scale, isOneToOneTarget) =>
              handleZoomChange('right', scale, isOneToOneTarget)}
            onPanChange={(pan) => handlePanChange('right', pan)}
          />
        {/if}
      </div>

      <div
        class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-3 py-1.5 text-xs tabular-nums"
      >
        <div
          class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground"
        >
          <span class="font-medium text-foreground">
            {t('compare.deltaLabel')}
          </span>
          {#if deltaParts.length > 0}
            {#each deltaParts as part, index (index)}
              <span>{part}</span>
            {/each}
          {:else}
            <span>—</span>
          {/if}
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <button
            type="button"
            class={iconButtonClass}
            aria-label={t('compare.previousPair')}
            title={t('compare.previousPair')}
            onclick={() => stepFocusedSlot(-1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            class={iconButtonClass}
            aria-label={t('compare.nextPair')}
            title={t('compare.nextPair')}
            onclick={() => stepFocusedSlot(1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    {:else if mode === 'duel'}
      <div class="grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 lg:grid-cols-2">
        {#if leftPhoto && rightPhoto}
          <ComparePane
            bind:this={paneARef}
            photo={leftPhoto}
            slotLabel={t('compare.slotLeft')}
            focused={focusedSlot === 'left'}
            allowZoom={true}
            zoomScale={zoomA}
            normalizedPan={panA}
            onFocus={() => (focusedSlot = 'left')}
            onPick={() => markPhoto(leftPhoto, 'pick')}
            onReject={() => markPhoto(leftPhoto, 'reject')}
            onUnflag={() => markPhoto(leftPhoto, 'unflag')}
            onZoomChange={(scale, isOneToOneTarget) =>
              handleZoomChange('left', scale, isOneToOneTarget)}
            onPanChange={(pan) => handlePanChange('left', pan)}
          />
          <ComparePane
            bind:this={paneBRef}
            photo={rightPhoto}
            slotLabel={t('compare.slotRight')}
            focused={focusedSlot === 'right'}
            allowZoom={true}
            zoomScale={zoomB}
            normalizedPan={panB}
            onFocus={() => (focusedSlot = 'right')}
            onPick={() => markPhoto(rightPhoto, 'pick')}
            onReject={() => markPhoto(rightPhoto, 'reject')}
            onUnflag={() => markPhoto(rightPhoto, 'unflag')}
            onZoomChange={(scale, isOneToOneTarget) =>
              handleZoomChange('right', scale, isOneToOneTarget)}
            onPanChange={(pan) => handlePanChange('right', pan)}
          />
        {/if}
      </div>

      <div
        class="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-border bg-card px-3 py-2"
      >
        <button
          type="button"
          class={topButtonClass}
          aria-label={t('compare.pickLeft')}
          title={t('compare.pickLeft')}
          onclick={() => markPhoto(leftPhoto, 'pick')}
        >
          {t('compare.pickLeft')}
        </button>
        <button
          type="button"
          class={topButtonClass}
          aria-label={t('compare.pickRight')}
          title={t('compare.pickRight')}
          onclick={() => markPhoto(rightPhoto, 'pick')}
        >
          {t('compare.pickRight')}
        </button>
        <button
          type="button"
          class={topButtonClass}
          aria-label={t('compare.pickBoth')}
          title={t('compare.pickBoth')}
          onclick={() => setBothFlags('pick')}
        >
          {t('compare.pickBoth')}
        </button>
        <button
          type="button"
          class={topButtonClass}
          aria-label={t('compare.rejectBoth')}
          title={t('compare.rejectBoth')}
          onclick={() => setBothFlags('reject')}
        >
          {t('compare.rejectBoth')}
        </button>
      </div>

      <div
        class="flex h-24 shrink-0 items-center gap-2 overflow-x-auto border-t border-border bg-card px-3 py-2"
      >
        {#each photos as photo, index (photo.path)}
          {@const thumbFlag = $cullFlags.get(photo.path) ?? 'unflagged'}
          {@const thumbSrc = gridThumbUrl(photo)}
          {@const isLeft = leftPhoto?.path === photo.path}
          {@const isRight = rightPhoto?.path === photo.path}
          <button
            type="button"
            class={filmstripButtonClass(photo)}
            aria-label={t('compare.frameOf', {
              index: index + 1,
              total: photos.length,
            })}
            title={photo.metadata.name}
            aria-pressed={isLeft || isRight}
            onclick={() => selectFilmstripFrame(index)}
          >
            {#if thumbSrc}
              <img
                src={thumbSrc}
                alt={photo.metadata.name}
                draggable="false"
                class={`h-full w-full object-contain ${
                  thumbFlag === 'rejected' ? 'opacity-[0.42]' : ''
                }`}
              />
            {:else}
              <span
                class="flex h-full w-full items-center justify-center text-muted-foreground"
              >
                <ImageOff size={16} aria-hidden="true" />
              </span>
            {/if}
            {#if isLeft}
              <span
                class="absolute left-1 top-1 rounded bg-black/65 px-1 py-0.5 text-[10px] font-medium leading-none text-white"
              >
                {t('compare.slotLeft')}
              </span>
            {/if}
            {#if isRight}
              <span
                class="absolute right-1 top-1 rounded bg-black/65 px-1 py-0.5 text-[10px] font-medium leading-none text-white"
              >
                {t('compare.slotRight')}
              </span>
            {/if}
            {#if thumbFlag === 'picked'}
              <span
                class="absolute bottom-1 right-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--lx-pick)] text-[var(--lx-pick-fg)]"
                aria-hidden="true"
              >
                <Flag size={10} class="fill-current" />
              </span>
            {:else if thumbFlag === 'rejected'}
              <span
                class="absolute bottom-1 right-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background/95 text-muted-foreground"
                aria-hidden="true"
              >
                <X size={10} />
              </span>
            {/if}
          </button>
        {/each}
      </div>
    {:else}
      <div class="grid min-h-0 flex-1 grid-cols-2 grid-rows-2 gap-2 p-2">
        {#each fourUpPage.page as photo, index (photo.path)}
          <ComparePane
            {photo}
            slotLabel={`${fourUpPage.shownStart + index}/${photos.length}`}
            focused={focusedFourUp === index}
            compact={true}
            allowZoom={false}
            zoomScale={1}
            normalizedPan={{ x: 0, y: 0 }}
            onFocus={() => (focusedFourUp = index)}
            onOpenLoupe={onOpenLoupe ? () => onOpenLoupe(photo) : undefined}
            onPick={() => markPhoto(photo, 'pick')}
            onReject={() => markPhoto(photo, 'reject')}
            onUnflag={() => markPhoto(photo, 'unflag')}
          />
        {/each}
      </div>

      <div
        class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-3 py-1.5 text-xs tabular-nums"
      >
        <div class="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>
            {t('compare.showingRange', {
              start: fourUpPage.shownStart,
              end: fourUpPage.shownEnd,
              total: photos.length,
            })}
          </span>
          {#if fourUpPage.remaining > 0}
            <span>
              · {tp(
                fourUpPage.remaining,
                'compare.remainingCount.one',
                'compare.remainingCount.other',
              )}
            </span>
          {/if}
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <button
            type="button"
            class={topButtonClass}
            disabled={fourUpPage.pageIndex <= 0}
            aria-label={t('compare.previousPage')}
            title={t('compare.previousPage')}
            onclick={() => changeFourUpPage(fourUpPage.pageIndex - 1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            <span>{t('compare.previousPage')}</span>
          </button>
          <button
            type="button"
            class={topButtonClass}
            disabled={fourUpPage.pageIndex >= fourUpPage.pageCount - 1}
            aria-label={t('compare.nextPage')}
            title={t('compare.nextPage')}
            onclick={() => changeFourUpPage(fourUpPage.pageIndex + 1)}
          >
            <span>{t('compare.nextPage')}</span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    {/if}
  </div>
{/if}

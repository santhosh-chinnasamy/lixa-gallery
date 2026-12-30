<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import { cn } from '$lib/utils';
  import { UNSUPPORTED_FORMAT_MESSAGE } from '$lib/imageSource';
  import {
    formatLabel,
    immediateViewerSrc,
    resolveViewerSrc,
  } from '$lib/photoView';
  import { webviewSafeImageSrc } from '$lib/protocolImage';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { untrack, onDestroy } from 'svelte';
  import { fade } from 'svelte/transition';
  import { tick } from 'svelte';
  import { get } from 'svelte/store';
  import { cullFlags, autoAdvance } from '../stores/galleryStore';
  import type { CullAction, CullFlag } from '../lib/cull';
  import {
    isTextEntry,
    labelFromKeyEvent,
    ratingFromKeyEvent,
    setShortcutLayer,
    shortcutHelpOpen,
    shortcutMatches,
  } from '$lib/shortcuts';
  import { labelSwatchClass, photoMarks } from '../stores/photoMarksStore';
  import Flag from '@lucide/svelte/icons/flag';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import Play from '@lucide/svelte/icons/play';
  import Pause from '@lucide/svelte/icons/pause';
  import SkipForward from '@lucide/svelte/icons/skip-forward';
  import SkipBack from '@lucide/svelte/icons/skip-back';
  import Shuffle from '@lucide/svelte/icons/shuffle';
  import Repeat from '@lucide/svelte/icons/repeat';
  import Maximize from '@lucide/svelte/icons/maximize';
  import Minimize from '@lucide/svelte/icons/minimize';
  import Info from '@lucide/svelte/icons/info';
  import X from '@lucide/svelte/icons/x';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Star from '@lucide/svelte/icons/star';
  import { warn as logWarn } from '$lib/logger';
  import { LruCache, VIEWER_PRELOAD_LIMIT } from '$lib/lruCache';
  import type { ColorLabel, PhotoMetadata } from '../types/photo';
  import { t } from '$lib/i18n';

  let {
    photos = [],
    startIndex = 0,
    open = $bindable(false),
    onClose,
  }: {
    photos: PhotoMetadata[];
    startIndex?: number;
    open: boolean;
    onClose?: () => void;
  } = $props();

  // Playback configuration
  const intervalOptions = [2, 3, 4, 5, 8, 10];
  let intervalSeconds = $state(4);
  let isPlaying = $state(true);
  let isShuffle = $state(false);
  let isLoop = $state(true);
  let isFullscreen = $state(false);
  let showHUD = $state(true);
  let showInfo = $state(false);
  let isHoveringHUD = $state(false);

  // Playback state
  let currentIndex = $state(0);
  let shuffleOrder = $state<number[]>([]);
  let shuffleIndex = $state(0);
  let progress = $state(0); // 0 to 100%
  let isImageLoaded = $state(false);
  let slideSrc = $state('');

  // Timing references (monotonic wall-clock)
  let rafId: number | null = null;
  let startTime = 0;
  let elapsedBeforePause = 0;
  let hudTimeoutRef: ReturnType<typeof setTimeout> | null = null;
  let loadSafetyTimeout: ReturnType<typeof setTimeout> | null = null;

  // Full-res preload cache. Cap and release so a long show cannot retain
  // every decoded frame in WebKit.
  type PreloadSlot = { img: HTMLImageElement; revoke: () => void };
  const preloadedImages = new LruCache<PreloadSlot>(
    VIEWER_PRELOAD_LIMIT,
    (slot) => {
      slot.img.src = '';
      slot.revoke();
    },
  );

  // Derive current photo
  const currentPhoto = $derived.by(() => {
    if (photos.length === 0) return null;
    if (isShuffle && shuffleOrder.length === photos.length) {
      const idx = shuffleOrder[shuffleIndex] ?? 0;
      return photos[idx] ?? null;
    }
    return photos[currentIndex] ?? null;
  });

  const cullFlag = $derived<CullFlag>(
    currentPhoto
      ? ($cullFlags.get(currentPhoto.path) ?? 'unflagged')
      : 'unflagged',
  );
  const isPicked = $derived(cullFlag === 'picked');
  const currentMarks = $derived(
    currentPhoto ? $photoMarks.get(currentPhoto.path) : undefined,
  );
  let markFeedback = $state<{
    label: 'Picked' | 'Rejected' | 'Unflagged';
    kind: 'pick' | 'reject' | 'unflag';
  } | null>(null);
  let markFeedbackTimeout: ReturnType<typeof setTimeout> | null = null;
  let marksFeedback = $state<{
    text: string;
    label: ColorLabel | null;
  } | null>(null);
  let marksFeedbackTimeout: ReturnType<typeof setTimeout> | null = null;

  function showMarkFeedback(action: CullAction) {
    if (markFeedbackTimeout) clearTimeout(markFeedbackTimeout);
    markFeedback =
      action === 'pick'
        ? { label: 'Picked', kind: 'pick' }
        : action === 'reject'
          ? { label: 'Rejected', kind: 'reject' }
          : { label: 'Unflagged', kind: 'unflag' };
    markFeedbackTimeout = setTimeout(() => {
      markFeedback = null;
    }, 550);
  }

  function labelName(label: ColorLabel): string {
    switch (label) {
      case 'red':
        return t('marks.labelRed');
      case 'yellow':
        return t('marks.labelYellow');
      case 'green':
        return t('marks.labelGreen');
      case 'blue':
        return t('marks.labelBlue');
      case 'purple':
        return t('marks.labelPurple');
    }
  }

  function showMarksFeedback(text: string, label: ColorLabel | null = null) {
    if (marksFeedbackTimeout) clearTimeout(marksFeedbackTimeout);
    marksFeedback = { text, label };
    marksFeedbackTimeout = setTimeout(() => {
      marksFeedback = null;
    }, 550);
  }

  const displayIndex = $derived(
    isShuffle ? shuffleIndex + 1 : currentIndex + 1,
  );

  // Shuffle array helper (Fisher-Yates)
  function createShuffledIndices(length: number, forceFirstIdx = -1): number[] {
    const indices = Array.from({ length }, (_, i) => i);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    if (forceFirstIdx >= 0) {
      const foundPos = indices.indexOf(forceFirstIdx);
      if (foundPos !== -1 && foundPos !== 0) {
        [indices[0], indices[foundPos]] = [indices[foundPos], indices[0]];
      }
    }
    return indices;
  }

  // Preload the next upcoming frame only
  function preloadUpcoming(startPos: number) {
    if (photos.length <= 1) return;
    let nextPhoto: PhotoMetadata | undefined;

    if (isShuffle && shuffleOrder.length === photos.length) {
      const nextPos = (startPos + 1) % shuffleOrder.length;
      const photoIdx = shuffleOrder[nextPos];
      if (photoIdx !== undefined) nextPhoto = photos[photoIdx];
    } else {
      nextPhoto = photos[(startPos + 1) % photos.length];
    }

    if (!nextPhoto || preloadedImages.has(nextPhoto.path)) return;
    const photo = nextPhoto;

    const warm = (raw: string | null) => {
      if (!raw || preloadedImages.has(photo.path)) return;
      void webviewSafeImageSrc(raw).then((safe) => {
        if (preloadedImages.has(photo.path)) {
          safe.revoke();
          return;
        }
        const img = new Image();
        img.src = safe.src;
        preloadedImages.set(photo.path, { img, revoke: safe.revoke });
      });
    };

    const ready = immediateViewerSrc(photo);
    if (ready) warm(ready);
    else if (photo.is_raw) void resolveViewerSrc(photo).then(warm);
  }

  $effect(() => {
    const photo = currentPhoto;
    if (!open || !photo) {
      slideSrc = '';
      return;
    }
    let cancelled = false;
    let revoke = () => {};

    const apply = async (raw: string | null) => {
      if (!raw) {
        if (!cancelled) handleImageError();
        return;
      }
      try {
        const safe = await webviewSafeImageSrc(raw);
        if (cancelled) {
          safe.revoke();
          return;
        }
        revoke = safe.revoke;
        slideSrc = safe.src;
      } catch {
        if (!cancelled) handleImageError();
      }
    };

    const ready = immediateViewerSrc(photo);
    if (ready) {
      void apply(ready);
    } else {
      slideSrc = '';
      void resolveViewerSrc(photo).then((src) => {
        if (cancelled) return;
        void apply(src);
      });
    }
    return () => {
      cancelled = true;
      revoke();
    };
  });

  // Animation frame ticker (monotonic wall-clock)
  function tickTimer() {
    if (
      !open ||
      !isPlaying ||
      isHoveringHUD ||
      !isImageLoaded ||
      photos.length <= 1
    ) {
      rafId = null;
      return;
    }

    const durationMs = intervalSeconds * 1000;
    const elapsed = performance.now() - startTime + elapsedBeforePause;
    progress = Math.min(100, (elapsed / durationMs) * 100);

    if (elapsed >= durationMs) {
      progress = 0;
      elapsedBeforePause = 0;
      nextSlide();
      return;
    }

    rafId = requestAnimationFrame(tickTimer);
  }

  function startAnimationLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    if (
      open &&
      isPlaying &&
      !isHoveringHUD &&
      isImageLoaded &&
      photos.length > 1
    ) {
      rafId = requestAnimationFrame(tickTimer);
    }
  }

  function pauseTimer() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (isImageLoaded) {
      elapsedBeforePause += performance.now() - startTime;
    }
  }

  function prepareImageLoad() {
    isImageLoaded = false;
    progress = 0;
    elapsedBeforePause = 0;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (loadSafetyTimeout) {
      clearTimeout(loadSafetyTimeout);
    }
    // Safety fallback: if onload doesn't fire within 800ms, start countdown anyway
    loadSafetyTimeout = setTimeout(() => {
      if (!isImageLoaded && open) {
        handleImageLoad();
      }
    }, 800);
  }

  function handleImageLoad() {
    if (loadSafetyTimeout) {
      clearTimeout(loadSafetyTimeout);
      loadSafetyTimeout = null;
    }
    if (!isImageLoaded) {
      isImageLoaded = true;
      startTime = performance.now();
      elapsedBeforePause = 0;
      startAnimationLoop();
    }
  }

  function handleImageError() {
    if (loadSafetyTimeout) {
      clearTimeout(loadSafetyTimeout);
      loadSafetyTimeout = null;
    }
    isImageLoaded = true;
    startTime = performance.now();
    elapsedBeforePause = 0;
    startAnimationLoop();
  }

  function nextSlide() {
    if (photos.length <= 1) return;
    prepareImageLoad();

    if (isShuffle) {
      if (shuffleIndex < shuffleOrder.length - 1) {
        shuffleIndex++;
      } else if (isLoop) {
        // Reshuffle loop: ensure first photo of new cycle is never the last one displayed
        const curr = shuffleOrder[shuffleIndex] ?? 0;
        const newOrder = createShuffledIndices(photos.length, -1);
        if (newOrder[0] === curr && newOrder.length > 1) {
          [newOrder[0], newOrder[1]] = [newOrder[1], newOrder[0]];
        }
        shuffleOrder = newOrder;
        shuffleIndex = 0;
      } else {
        isPlaying = false;
        return;
      }
      preloadUpcoming(shuffleIndex);
    } else {
      if (currentIndex < photos.length - 1) {
        currentIndex++;
      } else if (isLoop) {
        currentIndex = 0;
      } else {
        isPlaying = false;
        return;
      }
      preloadUpcoming(currentIndex);
    }
  }

  function prevSlide() {
    if (photos.length <= 1) return;
    prepareImageLoad();

    if (isShuffle) {
      if (shuffleIndex > 0) {
        shuffleIndex--;
      } else if (isLoop) {
        shuffleIndex = shuffleOrder.length - 1;
      }
      preloadUpcoming(shuffleIndex);
    } else {
      if (currentIndex > 0) {
        currentIndex--;
      } else if (isLoop) {
        currentIndex = photos.length - 1;
      }
      preloadUpcoming(currentIndex);
    }
  }

  function togglePlayPause() {
    isPlaying = !isPlaying;
    if (isPlaying) {
      startTime = performance.now();
      startAnimationLoop();
      resetHudTimer();
    } else {
      pauseTimer();
    }
  }

  function toggleShuffle() {
    if (!isShuffle) {
      shuffleOrder = createShuffledIndices(photos.length, currentIndex);
      shuffleIndex = 0;
      isShuffle = true;
      preloadUpcoming(0);
    } else {
      if (currentPhoto) {
        const found = photos.findIndex((p) => p.path === currentPhoto.path);
        if (found !== -1) currentIndex = found;
      }
      isShuffle = false;
      preloadUpcoming(currentIndex);
    }
  }

  function toggleLoop() {
    isLoop = !isLoop;
  }

  async function mark(action: CullAction, advance: boolean) {
    if (!currentPhoto) return;
    showMarkFeedback(action);
    const path = currentPhoto.path;
    const index = currentIndex;
    await cullFlags.apply(path, action);
    if (!advance || !get(autoAdvance)) return;
    await tick();
    const still = photos.findIndex((photo) => photo.path === path);
    if (still === -1) {
      if (photos.length === 0) {
        handleClose();
        return;
      }
      currentIndex = Math.min(index, photos.length - 1);
    } else if (still < photos.length - 1) {
      currentIndex = still + 1;
    }
  }

  function togglePick() {
    mark('pick', true);
  }

  function toggleReject() {
    mark('reject', true);
  }

  async function toggleFullscreen() {
    try {
      const appWindow = getCurrentWindow();
      const current = await appWindow.isFullscreen();
      await appWindow.setFullscreen(!current);
      isFullscreen = !current;
    } catch (err) {
      logWarn(`Unable to toggle fullscreen via Tauri window API: ${err}`);
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen().catch(() => {});
        isFullscreen = true;
      } else {
        await document.exitFullscreen().catch(() => {});
        isFullscreen = false;
      }
    }
  }

  async function exitFullscreenIfActive() {
    try {
      const appWindow = getCurrentWindow();
      const current = await appWindow.isFullscreen();
      if (current) {
        await appWindow.setFullscreen(false);
      }
    } catch {
      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }
    }
    isFullscreen = false;
  }

  function handleClose() {
    exitFullscreenIfActive();
    open = false;
    onClose?.();
  }

  function resetHudTimer() {
    showHUD = true;
    if (hudTimeoutRef) clearTimeout(hudTimeoutRef);

    if (isPlaying && !isHoveringHUD) {
      hudTimeoutRef = setTimeout(() => {
        if (!isHoveringHUD) {
          showHUD = false;
        }
      }, 2500);
    }
  }

  function handleMouseMove() {
    resetHudTimer();
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!open) return;
    if (isTextEntry(event.target)) return;
    if (get(shortcutHelpOpen)) return;

    if (shortcutMatches(event, 'play-pause')) {
      event.preventDefault();
      event.stopPropagation();
      togglePlayPause();
      return;
    }
    if (shortcutMatches(event, 'slide-next')) {
      event.preventDefault();
      event.stopPropagation();
      nextSlide();
      return;
    }
    if (shortcutMatches(event, 'slide-prev')) {
      event.preventDefault();
      event.stopPropagation();
      prevSlide();
      return;
    }
    if (shortcutMatches(event, 'pick')) {
      event.preventDefault();
      event.stopPropagation();
      mark('pick', true);
      return;
    }
    if (shortcutMatches(event, 'reject')) {
      event.preventDefault();
      event.stopPropagation();
      mark('reject', true);
      return;
    }
    if (shortcutMatches(event, 'unflag')) {
      event.preventDefault();
      event.stopPropagation();
      mark('unflag', true);
      return;
    }
    const rating = ratingFromKeyEvent(event);
    if (rating !== null && currentPhoto) {
      event.preventDefault();
      event.stopPropagation();
      void photoMarks.setRating(currentPhoto.path, rating);
      showMarksFeedback(
        rating === 0 ? 'Rating cleared' : t('marks.rating', { count: rating }),
      );
      return;
    }
    const label = labelFromKeyEvent(event);
    if (label && currentPhoto) {
      event.preventDefault();
      event.stopPropagation();
      const currentLabel = $photoMarks.get(currentPhoto.path)?.label ?? null;
      const clearing = currentLabel === label;
      void photoMarks.toggleLabel(currentPhoto.path, label);
      showMarksFeedback(
        clearing ? 'Label cleared' : labelName(label),
        clearing ? null : label,
      );
      return;
    }
    if (shortcutMatches(event, 'shuffle')) {
      event.preventDefault();
      event.stopPropagation();
      toggleShuffle();
      return;
    }
    if (shortcutMatches(event, 'repeat')) {
      event.preventDefault();
      event.stopPropagation();
      toggleLoop();
      return;
    }
    if (shortcutMatches(event, 'info')) {
      event.preventDefault();
      event.stopPropagation();
      showInfo = !showInfo;
      return;
    }
    if (event.key === 'F11') {
      event.stopPropagation();
      isFullscreen = !isFullscreen;
      return;
    }
    if (shortcutMatches(event, 'close')) {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
      return;
    }
  }

  // Format bytes for info overlay
  function formatBytes(bytes: number, decimals = 1) {
    if (!+bytes) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
  }

  // Guard to ensure initialization only runs once when modal opens
  let wasOpen = false;

  // Initialize when opened
  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
      untrack(() => {
        if (photos.length > 0) {
          currentIndex = Math.max(0, Math.min(startIndex, photos.length - 1));
          isShuffle = false;
          shuffleOrder = [];
          shuffleIndex = 0;
          isPlaying = true;
          showInfo = false;
          prepareImageLoad();
          preloadUpcoming(currentIndex);
          resetHudTimer();

          getCurrentWindow()
            .isFullscreen()
            .then((f) => (isFullscreen = f))
            .catch(() => {});
        }
      });
    } else if (!open && wasOpen) {
      wasOpen = false;
      untrack(() => {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (hudTimeoutRef) {
          clearTimeout(hudTimeoutRef);
          hudTimeoutRef = null;
        }
        if (loadSafetyTimeout) {
          clearTimeout(loadSafetyTimeout);
          loadSafetyTimeout = null;
        }
        if (markFeedbackTimeout) {
          clearTimeout(markFeedbackTimeout);
          markFeedbackTimeout = null;
        }
        if (marksFeedbackTimeout) {
          clearTimeout(marksFeedbackTimeout);
          marksFeedbackTimeout = null;
        }
        markFeedback = null;
        marksFeedback = null;
        preloadedImages.clear();
        progress = 0;
        elapsedBeforePause = 0;
        isImageLoaded = false;
      });
    }
  });

  onDestroy(() => {
    if (rafId) cancelAnimationFrame(rafId);
    if (hudTimeoutRef) clearTimeout(hudTimeoutRef);
    if (loadSafetyTimeout) clearTimeout(loadSafetyTimeout);
    if (markFeedbackTimeout) clearTimeout(markFeedbackTimeout);
    if (marksFeedbackTimeout) clearTimeout(marksFeedbackTimeout);
    preloadedImages.clear();
  });

  $effect(() => {
    if (!open) return;
    setShortcutLayer('slideshow', true);
    return () => setShortcutLayer('slideshow', false);
  });
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open && photos.length > 0}
  <div
    class={cn(
      'dark fixed inset-0 z-50 flex select-none flex-col justify-between overflow-hidden bg-[var(--lx-bg-well)]',
      !showHUD && 'cursor-none',
    )}
    role="dialog"
    aria-modal="true"
    aria-label="Photo Slideshow"
    tabindex="-1"
    onmousemove={handleMouseMove}
    in:fade={{ duration: 250 }}
    out:fade={{ duration: 200 }}
  >
    <!-- Top Countdown Progress Line -->
    <div
      class="absolute left-0 right-0 top-0 z-30 h-1 overflow-hidden bg-border"
    >
      <div
        class="h-full bg-[var(--lx-accent)] transition-none"
        style="width: {progress}%;"
      ></div>
    </div>

    <!-- Top Bar: Navigation Info, Speed & Controls -->
    <header
      class={cn(
        'absolute left-0 right-0 top-0 z-20 flex items-center justify-between p-4 transition-opacity duration-300 sm:p-6',
        showHUD ? 'opacity-100' : 'pointer-events-none opacity-0',
      )}
    >
      <div class="flex items-center gap-3">
        <!-- Slide Counter -->
        <span
          class="rounded-sm border border-border bg-card/95 px-2.5 py-1 text-xs font-medium tabular-nums text-[var(--lx-fg)]"
        >
          {displayIndex} / {photos.length}
        </span>

        <!-- Filename & Details -->
        {#if currentPhoto}
          <div class="hidden max-w-md truncate sm:block">
            <p class="truncate text-sm font-medium text-[var(--lx-fg)]">
              {currentPhoto.metadata.name}
            </p>
          </div>
        {/if}
      </div>

      <div class="flex items-center gap-2">
        <!-- Info Overlay Toggle -->
        <Button
          variant="ghost"
          size="icon"
          onclick={() => (showInfo = !showInfo)}
          class={cn(
            'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
            showInfo && 'bg-accent text-[var(--lx-fg)] hover:bg-accent',
          )}
          aria-label="Toggle Image Information (I)"
          title="Toggle Image Info (I)"
        >
          <Info size={18} />
        </Button>

        <!-- Fullscreen Toggle -->
        <Button
          variant="ghost"
          size="icon"
          onclick={toggleFullscreen}
          class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label="Toggle Fullscreen (F11)"
          title="Toggle Fullscreen (F11)"
        >
          {#if isFullscreen}
            <Minimize size={18} />
          {:else}
            <Maximize size={18} />
          {/if}
        </Button>

        <!-- Exit Slideshow Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={handleClose}
          class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm border border-border bg-card/95 text-[var(--lx-fg)] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label="Close Slideshow (Esc)"
          title="Close Slideshow (Esc)"
        >
          <X size={18} />
        </Button>
      </div>
    </header>

    <!-- Main Presentation Viewport -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <main
      class={cn(
        'relative flex h-full w-full flex-1 items-center justify-center overflow-hidden',
        showHUD ? 'cursor-pointer' : 'cursor-none',
      )}
      onclick={(e) => {
        if (
          e.target === e.currentTarget ||
          (e.target as HTMLElement).tagName === 'IMG'
        ) {
          togglePlayPause();
        }
      }}
    >
      {#if cullFlag === 'picked'}
        <div
          class="pointer-events-none absolute left-4 top-14 z-20 flex items-center gap-1.5 rounded-md border border-[var(--lx-pick)] bg-[var(--lx-pick)] px-2.5 py-1 text-xs font-medium text-[var(--lx-pick-fg)] sm:left-6 sm:top-16"
        >
          <Flag size={13} class="fill-current" />
          Picked
        </div>
      {:else if cullFlag === 'rejected'}
        <div
          class="pointer-events-none absolute left-4 top-14 z-20 flex items-center gap-1.5 rounded-md border border-border bg-card/95 px-2.5 py-1 text-xs font-medium text-[var(--lx-fg-muted)] sm:left-6 sm:top-16"
        >
          <X size={13} />
          Rejected
        </div>
      {/if}

      {#if (currentMarks?.rating ?? 0) > 0 || currentMarks?.label}
        <div
          class="pointer-events-none absolute left-4 top-[6.25rem] z-20 flex items-center gap-1 rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm sm:left-6 sm:top-[6.5rem]"
        >
          {#if currentMarks?.label}
            <span
              class={`h-2 w-2 rounded-full ${labelSwatchClass(currentMarks.label)}`}
              aria-hidden="true"
            ></span>
          {/if}
          {#if (currentMarks?.rating ?? 0) > 0}
            <Star size={10} class="fill-current" aria-hidden="true" />
            <span class="tabular-nums">{currentMarks?.rating}</span>
          {/if}
        </div>
      {/if}

      {#if markFeedback}
        <div
          class="pointer-events-none absolute inset-0 z-30 flex items-center justify-center"
          in:fade={{ duration: 120 }}
          out:fade={{ duration: 180 }}
        >
          <div
            class="flex items-center gap-2 rounded-md border border-border bg-card/95 px-4 py-2 text-sm font-medium text-[var(--lx-fg)]"
          >
            {#if markFeedback.kind === 'pick'}
              <Flag
                size={16}
                class="fill-[var(--lx-pick)] text-[var(--lx-pick)]"
              />
              <span class="text-[var(--lx-pick)]">{markFeedback.label}</span>
            {:else if markFeedback.kind === 'reject'}
              <X size={16} />
              <span>{markFeedback.label}</span>
            {:else}
              <span>{markFeedback.label}</span>
            {/if}
          </div>
        </div>
      {/if}

      {#if marksFeedback}
        <div
          class="pointer-events-none absolute inset-0 z-30 flex items-center justify-center"
          in:fade={{ duration: 120 }}
          out:fade={{ duration: 180 }}
        >
          <div
            class="flex items-center gap-2 rounded-md border border-border bg-card/95 px-4 py-2 text-sm font-medium text-[var(--lx-fg)]"
          >
            {#if marksFeedback.label}
              <span
                class={`h-2.5 w-2.5 rounded-full ${labelSwatchClass(marksFeedback.label)}`}
                aria-hidden="true"
              ></span>
            {/if}
            <span>{marksFeedback.text}</span>
          </div>
        </div>
      {/if}

      <!-- Edge Navigation Chevrons -->
      <button
        type="button"
        class={cn(
          'absolute left-4 top-1/2 z-20 -translate-y-1/2 rounded-md border border-border bg-card/95 p-2 text-[var(--lx-fg-muted)] transition-colors hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
          showHUD ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        onmouseenter={() => pauseTimer()}
        onmouseleave={() => {
          if (isPlaying) {
            startTime = performance.now();
            startAnimationLoop();
          }
        }}
        onclick={(e) => {
          e.stopPropagation();
          prevSlide();
        }}
        aria-label="Previous Slide"
        title="Previous Slide (←)"
      >
        <ChevronLeft size={28} />
      </button>

      <button
        type="button"
        class={cn(
          'absolute right-4 top-1/2 z-20 -translate-y-1/2 rounded-md border border-border bg-card/95 p-2 text-[var(--lx-fg-muted)] transition-colors hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
          showHUD ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        onmouseenter={() => pauseTimer()}
        onmouseleave={() => {
          if (isPlaying) {
            startTime = performance.now();
            startAnimationLoop();
          }
        }}
        onclick={(e) => {
          e.stopPropagation();
          nextSlide();
        }}
        aria-label="Next Slide"
        title="Next Slide (→)"
      >
        <ChevronRight size={28} />
      </button>

      <!-- Keyed Image Crossfade: completely eliminates WebKit texture reuse ghosting -->
      {#if currentPhoto}
        {#key currentPhoto.path}
          {#if slideSrc}
            <img
              src={slideSrc}
              alt={currentPhoto.metadata.name}
              onload={handleImageLoad}
              onerror={handleImageError}
              in:fade={{ duration: 400 }}
              out:fade={{ duration: 400 }}
              class={`absolute inset-0 m-auto max-h-full max-w-full select-none object-contain ${
                cullFlag === 'rejected' ? 'opacity-50' : ''
              }`}
              draggable="false"
            />
          {:else}
            <div
              class="absolute inset-0 z-10 flex items-center justify-center px-8 text-center text-[var(--lx-fg)]"
              in:fade={{ duration: 400 }}
              out:fade={{ duration: 400 }}
            >
              <p class="text-lg">{UNSUPPORTED_FORMAT_MESSAGE}</p>
            </div>
          {/if}
        {/key}
      {/if}

      <!-- Detailed Info Overlay Card -->
      {#if showInfo && currentPhoto}
        <div
          class="absolute bottom-24 left-6 z-20 max-w-sm rounded-md border border-border bg-[var(--lx-bg-chrome)] p-4 text-[var(--lx-fg)]"
          in:fade={{ duration: 150 }}
          out:fade={{ duration: 100 }}
        >
          <div
            class="mb-2 flex items-center justify-between border-b border-border pb-2"
          >
            <span
              class="text-xs font-semibold uppercase tracking-wider text-[var(--lx-fg-muted)]"
            >
              Photo Info
            </span>
            <span class="text-[11px] capitalize text-[var(--lx-fg-muted)]">
              {formatLabel(currentPhoto)}
            </span>
          </div>
          <div class="space-y-1.5 text-xs">
            <p class="truncate font-medium text-[var(--lx-fg)]">
              {currentPhoto.metadata.name}
            </p>
            <div class="flex justify-between text-[var(--lx-fg-muted)]">
              <span>Size:</span>
              <span class="font-mono text-[var(--lx-fg)]"
                >{formatBytes(currentPhoto.metadata.size)}</span
              >
            </div>
            {#if currentPhoto.exif?.camera}
              <div class="flex justify-between gap-4 text-[var(--lx-fg-muted)]">
                <span>Camera:</span>
                <span class="truncate text-[var(--lx-fg)]"
                  >{currentPhoto.exif.camera}</span
                >
              </div>
            {/if}
            {#if currentPhoto.exif?.shutter || currentPhoto.exif?.aperture || currentPhoto.exif?.iso}
              <div class="flex justify-between gap-4 text-[var(--lx-fg-muted)]">
                <span>Exposure:</span>
                <span class="truncate text-[var(--lx-fg)]">
                  {[
                    currentPhoto.exif?.shutter,
                    currentPhoto.exif?.aperture,
                    currentPhoto.exif?.iso
                      ? `ISO ${currentPhoto.exif.iso}`
                      : '',
                    currentPhoto.exif?.focal_length,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
            {/if}
            {#if currentPhoto.exif?.date}
              <div class="flex justify-between gap-4 text-[var(--lx-fg-muted)]">
                <span>Taken:</span>
                <span class="text-[var(--lx-fg)]">{currentPhoto.exif.date}</span
                >
              </div>
            {/if}
            <div class="flex justify-between text-[var(--lx-fg-muted)]">
              <span>Modified:</span>
              <span class="text-[var(--lx-fg)]">
                {new Intl.DateTimeFormat(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(new Date(currentPhoto.metadata.modified * 1000))}
              </span>
            </div>
            <div class="truncate pt-1 text-[11px] text-[var(--lx-fg-muted)]">
              {currentPhoto.path}
            </div>
          </div>
        </div>
      {/if}
    </main>

    <!-- Floating Bottom HUD Bar -->
    <footer
      class={cn(
        'absolute bottom-6 left-0 right-0 z-20 flex justify-center px-4 transition-opacity duration-300',
        showHUD ? 'opacity-100' : 'pointer-events-none opacity-0',
      )}
      onmouseenter={() => {
        isHoveringHUD = true;
        pauseTimer();
      }}
      onmouseleave={() => {
        isHoveringHUD = false;
        if (isPlaying) {
          startTime = performance.now();
          startAnimationLoop();
        }
        resetHudTimer();
      }}
      role="region"
      aria-label="Slideshow Controls"
    >
      <div
        class="flex flex-wrap items-center justify-center gap-1.5 rounded-md border border-border bg-card/95 px-3 py-1.5 text-[var(--lx-fg)] sm:gap-2"
      >
        <!-- Previous Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={prevSlide}
          class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label="Previous Slide (Left Arrow)"
          title="Previous Slide (←)"
        >
          <SkipBack size={17} />
        </Button>

        <!-- Play / Pause Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={togglePlayPause}
          class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-accent text-[var(--lx-fg)] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label={isPlaying
            ? 'Pause Slideshow (Space)'
            : 'Play Slideshow (Space)'}
          title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
        >
          {#if isPlaying}
            <Pause size={20} class="fill-current" />
          {:else}
            <Play size={20} class="ml-0.5 fill-current" />
          {/if}
        </Button>

        <!-- Next Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={nextSlide}
          class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label="Next Slide (Right Arrow)"
          title="Next Slide (→)"
        >
          <SkipForward size={17} />
        </Button>

        <div class="mx-1 h-5 w-px bg-border" aria-hidden="true"></div>

        <!-- Speed / Interval Selector -->
        <div
          class="flex items-center rounded-sm border border-border bg-[var(--lx-bg-well)] p-0.5"
        >
          {#each intervalOptions as sec}
            <button
              type="button"
              onclick={() => {
                intervalSeconds = sec;
                progress = 0;
                elapsedBeforePause = 0;
                startTime = performance.now();
              }}
              class={cn(
                'rounded-sm px-2 py-0.5 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
                intervalSeconds === sec
                  ? 'bg-[var(--lx-accent)] font-semibold text-[var(--lx-accent-fg)]'
                  : 'text-[var(--lx-fg-muted)] hover:text-[var(--lx-fg)]',
              )}
              aria-label={t('slideshow.slideDuration', { seconds: sec })}
              title={t('slideshow.slideDuration', { seconds: sec })}
            >
              {sec}s
            </button>
          {/each}
        </div>

        <div class="mx-1 h-5 w-px bg-border" aria-hidden="true"></div>

        <!-- Shuffle Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={toggleShuffle}
          class={cn(
            'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
            isShuffle && 'bg-accent text-[var(--lx-fg)] hover:bg-accent',
          )}
          aria-label="Toggle Shuffle (S)"
          title={isShuffle ? 'Shuffle Active (S)' : 'Shuffle Disabled (S)'}
          aria-pressed={isShuffle}
        >
          <Shuffle size={16} />
        </Button>

        <!-- Loop / Repeat Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={toggleLoop}
          class={cn(
            'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
            isLoop && 'bg-accent text-[var(--lx-fg)] hover:bg-accent',
          )}
          aria-label="Toggle Loop (R)"
          title={isLoop ? 'Loop Active (R)' : 'Loop Disabled (R)'}
          aria-pressed={isLoop}
        >
          <Repeat size={16} />
        </Button>

        <div class="mx-1 h-5 w-px bg-border" aria-hidden="true"></div>

        <!-- Pick Button -->
        <Button
          variant="ghost"
          size="icon"
          onclick={togglePick}
          class={cn(
            'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
            isPicked &&
              'bg-[var(--lx-pick)] text-[var(--lx-pick-fg)] hover:bg-[var(--lx-pick)] hover:text-[var(--lx-pick-fg)]',
          )}
          aria-label={isPicked ? 'Unflag pick (P)' : 'Pick (P)'}
          title={isPicked ? 'Picked (P)' : 'Pick (P)'}
          aria-pressed={isPicked}
        >
          <Flag size={16} class={isPicked ? 'fill-current' : ''} />
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onclick={toggleReject}
          class={cn(
            'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]',
            cullFlag === 'rejected' &&
              'bg-accent text-[var(--lx-fg)] hover:bg-accent',
          )}
          aria-label={cullFlag === 'rejected'
            ? 'Unflag reject (X)'
            : 'Reject (X)'}
          title={cullFlag === 'rejected' ? 'Rejected (X)' : 'Reject (X)'}
          aria-pressed={cullFlag === 'rejected'}
        >
          <X size={16} />
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onclick={() => mark('unflag', true)}
          disabled={cullFlag === 'unflagged'}
          class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--lx-fg-muted)] transition-colors hover:bg-accent hover:text-[var(--lx-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
          aria-label="Unflag (U)"
          title="Unflag (U)"
        >
          <Undo2 size={16} />
        </Button>
      </div>
    </footer>
  </div>
{/if}

<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    prefersDecodedPreview,
    UNSUPPORTED_FORMAT_MESSAGE,
  } from '$lib/imageSource';
  import { LruCache, VIEWER_PRELOAD_LIMIT } from '$lib/lruCache';
  import { cn } from '$lib/utils';
  import { fade, scale as scaleTransition } from 'svelte/transition';
  import { tick, untrack } from 'svelte';
  import { get } from 'svelte/store';
  import {
    currentFolder,
    favorites,
    photos,
    cullFlags,
    autoAdvance,
  } from '../stores/galleryStore';
  import type { CullAction, CullFlag } from '../lib/cull';
  import {
    isTextEntry,
    setShortcutLayer,
    shortcutHelpOpen,
    shortcutMatches,
  } from '$lib/shortcuts';
  import {
    formatLabel,
    immediateViewerSrc,
    previewIsCached,
    resolveViewerSrc,
    warmViewerPreview,
  } from '$lib/photoView';
  import { gridThumbUrl } from '$lib/gridThumbUrl';
  import { previewUrl } from '$lib/thumbnail';
  import { probe, probeWarn } from '$lib/debugProbe';
  import { webviewSafeImageSrc } from '$lib/protocolImage';
  import {
    clampPanOffsets,
    fitScaleFor,
    scaleForOneToOne,
    zoomLabel,
    zoomTowardPoint,
  } from '$lib/viewerZoom';
  import Filename from './Filename.svelte';
  import X from '@lucide/svelte/icons/x';
  import Info from '@lucide/svelte/icons/info';
  import ImageModalControls from './ImageModalControls.svelte';
  import SlideshowModal from './SlideshowModal.svelte';
  import { page } from '$app/state';
  import type { PhotoMetadata } from '../types/photo';

  // Props using Svelte 5 props rune
  let {
    selectedImage = $bindable(),
    onClose,
    photos: photosProp,
    source = page.url.pathname === '/' || page.url.pathname === '/index.html'
      ? 'all'
      : 'favorites',
  }: {
    selectedImage: PhotoMetadata | null;
    onClose: () => void;
    photos?: PhotoMetadata[];
    source?: 'all' | 'favorites';
  } = $props();

  // Reactive derived values
  const photoSource = $derived(
    photosProp ??
      (source === 'favorites'
        ? $photos.filter((photo) => $favorites.has(photo.path))
        : $photos),
  );

  const currentIndex = $derived.by(() => {
    if (!selectedImage) return -1;
    const currentPath = selectedImage.path;
    return photoSource.findIndex((photo) => photo.path === currentPath);
  });

  const canShowPrevious = $derived(currentIndex > 0);
  const canShowNext = $derived(currentIndex < photoSource.length - 1);
  const isFavourite = $derived(
    selectedImage ? $favorites.has(selectedImage.path) : false,
  );
  const cullFlag = $derived<CullFlag>(
    selectedImage
      ? ($cullFlags.get(selectedImage.path) ?? 'unflagged')
      : 'unflagged',
  );
  const fileName = $derived(selectedImage?.metadata.name);

  // Modal and Image states
  let isSlideshowOpen = $state(false);
  let imageLoaded = $state(false);
  let imageError = $state(false);
  let blurSrc = $state<string | null>(null);
  // Full-size originals. Capped so stepping through a shoot cannot keep
  // every visited file alive, and cleared when the viewer closes or the
  // open folder changes.
  type PreloadSlot = { img: HTMLImageElement; revoke: () => void };
  const preloadedImages = new LruCache<PreloadSlot>(
    VIEWER_PRELOAD_LIMIT,
    (slot) => {
      slot.img.src = '';
      slot.revoke();
    },
  );
  let preloadedFolder: string | null = null;

  let showInfo = $state(false);
  let imageWidth = $state(0);
  let imageHeight = $state(0);
  let viewerSrc = $state('');

  let showUI = $state(true);
  let uiTimeoutRef: ReturnType<typeof setTimeout>;

  // Zoom, Pan, and Filter states
  let zoomScale = $state(1.0);
  let offsetX = $state(0);
  let offsetY = $state(0);
  let zoomLocked = $state(false);
  let isDragging = $state(false);
  let activeFilter = $state<'none' | 'grayscale' | 'sepia' | 'invert'>('none');

  let imageEl = $state<HTMLImageElement | null>(null);
  let containerEl = $state<HTMLDivElement | null>(null);
  let containerWidth = $state(0);
  let containerHeight = $state(0);

  // Last pointer position relative to the image container center.
  let pointerRelX = $state(0);
  let pointerRelY = $state(0);

  const oneToOneScale = $derived(
    scaleForOneToOne(imageWidth, imageHeight, containerWidth, containerHeight),
  );
  const maxZoom = $derived(Math.min(16.0, Math.max(5.0, oneToOneScale)));
  const zoomDisplayLabel = $derived(
    zoomLabel(
      zoomScale,
      imageWidth,
      imageHeight,
      containerWidth,
      containerHeight,
    ),
  );
  const isFitted = $derived(zoomScale <= 1.001);
  const isOneToOne = $derived(
    !isFitted && Math.abs(zoomScale - oneToOneScale) < 0.01,
  );

  // Mouse drag coordinates
  let startX = 0;
  let startY = 0;

  // Touch gesture state
  let isTouchDragging = $state(false);
  let touchStartX = 0;
  let touchStartY = 0;
  let initialPinchDistance = 0;
  let initialScale = 1.0;

  function resetZoom() {
    zoomScale = 1.0;
    offsetX = 0;
    offsetY = 0;
  }

  function mark(action: CullAction, advance: boolean) {
    if (!selectedImage) return;
    const path = selectedImage.path;
    const sourceSnapshot = photoSource;
    const index = sourceSnapshot.findIndex((photo) => photo.path === path);
    const shouldAdvance = advance && get(autoAdvance);
    void cullFlags.apply(path, action, { toggle: !shouldAdvance });
    if (!shouldAdvance) return;

    const updated = photoSource;
    if (updated.length === 0) {
      onClose();
      return;
    }
    const still = updated.findIndex((photo) => photo.path === path);
    if (still === -1) {
      void tick().then(() => {
        const latest = photoSource;
        if (latest.length === 0) {
          onClose();
          return;
        }
        selectedImage =
          latest[Math.min(Math.max(index, 0), latest.length - 1)] ?? null;
      });
      return;
    }
    if (still < updated.length - 1) {
      selectedImage = updated[still + 1];
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!selectedImage || isSlideshowOpen) return;
    if (isTextEntry(event.target)) return;
    if (get(shortcutHelpOpen) || event.defaultPrevented) return;

    if (shortcutMatches(event, 'zoom-in')) {
      event.preventDefault();
      zoomIn();
      return;
    }
    if (shortcutMatches(event, 'zoom-out')) {
      event.preventDefault();
      zoomOut();
      return;
    }
    if (shortcutMatches(event, 'zoom-reset')) {
      event.preventDefault();
      resetZoom();
      return;
    }
    if (shortcutMatches(event, 'zoom-toggle')) {
      event.preventDefault();
      toggleZoomOneToOne();
      return;
    }

    if (shortcutMatches(event, 'viewer-prev')) {
      event.preventDefault();
      showPrevious();
      return;
    }
    if (shortcutMatches(event, 'viewer-next')) {
      event.preventDefault();
      showNext();
      return;
    }
    if (shortcutMatches(event, 'pick')) {
      event.preventDefault();
      mark('pick', true);
      return;
    }
    if (shortcutMatches(event, 'reject')) {
      event.preventDefault();
      mark('reject', true);
      return;
    }
    if (shortcutMatches(event, 'unflag')) {
      event.preventDefault();
      mark('unflag', true);
      return;
    }
    if (shortcutMatches(event, 'info')) {
      event.preventDefault();
      toggleInfo();
      return;
    }
    if (shortcutMatches(event, 'start-slideshow')) {
      event.preventDefault();
      isSlideshowOpen = true;
      return;
    }
    if (shortcutMatches(event, 'close')) {
      event.preventDefault();
      onClose();
      return;
    }
  }

  function toggleFavorite() {
    if (selectedImage) mark('pick', false);
  }

  function toggleReject() {
    if (selectedImage) mark('reject', false);
  }

  function showPrevious() {
    if (canShowPrevious) {
      selectedImage = photoSource[currentIndex - 1];
    }
  }

  function showNext() {
    if (canShowNext) {
      selectedImage = photoSource[currentIndex + 1];
    }
  }

  function handleBackdropClick(event: Event) {
    if (event.target === event.currentTarget) {
      onClose();
    }
  }

  function handleImageLoad(e: Event) {
    const img = e.target as HTMLImageElement;
    imageWidth = img.naturalWidth;
    imageHeight = img.naturalHeight;
    imageLoaded = true;
    imageError = false;
  }

  function handleImageError() {
    imageError = true;
    imageLoaded = false;
    probeWarn('modal.img.onerror', {
      name: fileName ?? null,
      src: viewerSrc.slice(0, 80),
    });
  }

  // Preload adjacent images through the same blob bridge as the main viewer.
  function preloadAdjacentImages() {
    if (!selectedImage || currentIndex === -1) return;

    const indicesToPreload = [];
    if (canShowPrevious) indicesToPreload.push(currentIndex - 1);
    if (canShowNext) indicesToPreload.push(currentIndex + 1);

    indicesToPreload.forEach((index) => {
      const photo = photoSource[index];
      if (!photo || preloadedImages.has(photo.path)) return;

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

      // Large originals: neighbours warm the small decoded preview (cheap to
      // keep and fast to paint) or ask for one in the background. Only a cold
      // preview falls back to warming the full original.
      if (prefersDecodedPreview(photo)) {
        void previewIsCached(photo).then((cached) => {
          if (cached) warm(previewUrl(photo));
          else warmViewerPreview(photo);
        });
        return;
      }

      const ready = immediateViewerSrc(photo);
      if (ready) warm(ready);
      else if (photo.is_raw) void resolveViewerSrc(photo).then(warm);
    });
  }

  // Zoom / Pan helper functions
  function clamp(val: number, min: number, max: number) {
    return Math.max(min, Math.min(max, val));
  }

  function getRenderedSize() {
    if (imageEl && imageEl.clientWidth > 0 && imageEl.clientHeight > 0) {
      return { width: imageEl.clientWidth, height: imageEl.clientHeight };
    }
    const fitScale = fitScaleFor(
      imageWidth,
      imageHeight,
      containerWidth,
      containerHeight,
    );
    const shownFitScale = Math.min(1, fitScale);
    return {
      width: imageWidth > 0 ? imageWidth * shownFitScale : containerWidth,
      height: imageHeight > 0 ? imageHeight * shownFitScale : containerHeight,
    };
  }

  function getBounds() {
    if (!containerWidth || !containerHeight) {
      return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
    }
    const rendered = getRenderedSize();

    // Bounds check to prevent panning empty space when zoomed image fits or exceeds screen
    const maxOffsetX = Math.max(
      0,
      (rendered.width * zoomScale - containerWidth) / 2,
    );
    const maxOffsetY = Math.max(
      0,
      (rendered.height * zoomScale - containerHeight) / 2,
    );
    return {
      minX: -maxOffsetX,
      maxX: maxOffsetX,
      minY: -maxOffsetY,
      maxY: maxOffsetY,
    };
  }

  function clampOffsets() {
    const rendered = getRenderedSize();
    const bounded = clampPanOffsets(
      offsetX,
      offsetY,
      rendered.width,
      rendered.height,
      zoomScale,
      containerWidth,
      containerHeight,
    );
    offsetX = bounded.offsetX;
    offsetY = bounded.offsetY;
  }

  function pointerRelativeTo(e: MouseEvent | WheelEvent) {
    const el = containerEl;
    if (!el) return { x: pointerRelX, y: pointerRelY };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { x: pointerRelX, y: pointerRelY };
    }
    return {
      x: e.clientX - (rect.left + rect.width / 2),
      y: e.clientY - (rect.top + rect.height / 2),
    };
  }

  function zoomTo(targetScale: number, relX = pointerRelX, relY = pointerRelY) {
    const nextScale = clamp(targetScale, 1.0, maxZoom);
    if (nextScale <= 1.001) {
      resetZoom();
      return;
    }
    const moved = zoomTowardPoint(
      zoomScale,
      nextScale,
      offsetX,
      offsetY,
      relX,
      relY,
    );
    const rendered = getRenderedSize();
    const bounded = clampPanOffsets(
      moved.offsetX,
      moved.offsetY,
      rendered.width,
      rendered.height,
      moved.scale,
      containerWidth,
      containerHeight,
    );
    zoomScale = moved.scale;
    offsetX = bounded.offsetX;
    offsetY = bounded.offsetY;
  }

  function toggleZoomOneToOne() {
    if (zoomScale > 1.001) {
      resetZoom();
      return;
    }
    const target = scaleForOneToOne(
      imageWidth,
      imageHeight,
      containerWidth,
      containerHeight,
    );
    if (target <= 1.001) return;
    zoomTo(target, pointerRelX, pointerRelY);
  }

  function toggleZoomLock() {
    zoomLocked = !zoomLocked;
  }

  function zoomIn() {
    zoomTo(zoomScale + 0.5);
  }

  function zoomOut() {
    zoomTo(zoomScale - 0.5);
  }

  function resetAll() {
    zoomScale = 1.0;
    offsetX = 0;
    offsetY = 0;
    activeFilter = 'none';
  }

  // Mouse Dragging handlers
  function handleMouseDown(e: MouseEvent) {
    if (zoomScale <= 1.0) return;
    e.preventDefault();
    isDragging = true;
    startX = e.clientX - offsetX;
    startY = e.clientY - offsetY;
  }

  function handleWindowMouseMove(e: MouseEvent) {
    resetUITimer();
    const el = containerEl;
    if (el) {
      const rect = el.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom
      ) {
        pointerRelX = e.clientX - (rect.left + rect.width / 2);
        pointerRelY = e.clientY - (rect.top + rect.height / 2);
      }
    }
    if (!isDragging) return;
    const bounds = getBounds();
    offsetX = clamp(e.clientX - startX, bounds.minX, bounds.maxX);
    offsetY = clamp(e.clientY - startY, bounds.minY, bounds.maxY);
  }

  function handleWindowMouseUp() {
    isDragging = false;
    isTouchDragging = false;
  }

  function handleDoubleClick(e: MouseEvent) {
    e.preventDefault();
    const rel = pointerRelativeTo(e);
    pointerRelX = rel.x;
    pointerRelY = rel.y;
    if (zoomScale > 1.001) {
      resetZoom();
      return;
    }
    const target = scaleForOneToOne(
      imageWidth,
      imageHeight,
      containerWidth,
      containerHeight,
    );
    if (target <= 1.001) return;
    zoomTo(target, rel.x, rel.y);
  }

  function handleWheel(e: WheelEvent) {
    if (!imageLoaded) return;
    e.preventDefault();
    const rel = pointerRelativeTo(e);
    pointerRelX = rel.x;
    pointerRelY = rel.y;
    const zoomFactor = 1.1;
    let newScale = zoomScale;
    if (e.deltaY < 0) {
      newScale = Math.min(maxZoom, zoomScale * zoomFactor);
    } else {
      newScale = Math.max(1.0, zoomScale / zoomFactor);
    }
    zoomTo(newScale, rel.x, rel.y);
  }

  // Touch gesture handlers
  function handleTouchStart(e: TouchEvent) {
    resetUITimer();
    if (!imageLoaded) return;

    if (e.touches.length === 1) {
      if (zoomScale > 1.0) {
        isTouchDragging = true;
        touchStartX = e.touches[0].clientX - offsetX;
        touchStartY = e.touches[0].clientY - offsetY;
      }
    } else if (e.touches.length === 2) {
      isTouchDragging = false;
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      initialPinchDistance = Math.sqrt(dx * dx + dy * dy);
      initialScale = zoomScale;
    }
  }

  function handleTouchMove(e: TouchEvent) {
    resetUITimer();
    if (!imageLoaded) return;

    if (e.touches.length === 1 && isTouchDragging) {
      e.preventDefault();
      const bounds = getBounds();
      offsetX = clamp(
        e.touches[0].clientX - touchStartX,
        bounds.minX,
        bounds.maxX,
      );
      offsetY = clamp(
        e.touches[0].clientY - touchStartY,
        bounds.minY,
        bounds.maxY,
      );
    } else if (e.touches.length === 2 && initialPinchDistance > 0) {
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const currentDistance = Math.sqrt(dx * dx + dy * dy);
      const factor = currentDistance / initialPinchDistance;
      zoomScale = clamp(initialScale * factor, 1.0, maxZoom);
    }
  }

  function handleTouchEnd(e: TouchEvent) {
    if (e.touches.length === 0) {
      isTouchDragging = false;
      initialPinchDistance = 0;
    } else if (e.touches.length === 1) {
      isTouchDragging = true;
      touchStartX = e.touches[0].clientX - offsetX;
      touchStartY = e.touches[0].clientY - offsetY;
      initialPinchDistance = 0;
    }
  }

  // Info / Utility functions
  function formatBytes(bytes: number, decimals = 2) {
    if (!+bytes) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
  }

  function toggleInfo() {
    showInfo = !showInfo;
  }

  function resetUITimer() {
    showUI = true;
    clearTimeout(uiTimeoutRef);
    uiTimeoutRef = setTimeout(() => {
      // Don't auto-hide UI if zoomed in or dragging
      if (zoomScale === 1.0 && !isDragging && !isTouchDragging) {
        showUI = false;
      }
    }, 2500);
  }

  function handleMouseLeave() {
    clearTimeout(uiTimeoutRef);
    // Don't auto-hide UI if zoomed in
    if (zoomScale === 1.0) {
      showUI = false;
    }
  }

  // Filter style string builder
  const filterStyle = $derived.by(() => {
    switch (activeFilter) {
      case 'grayscale':
        return 'grayscale(100%)';
      case 'sepia':
        return 'sepia(100%)';
      case 'invert':
        return 'invert(100%)';
      default:
        return '';
    }
  });

  // Effects for reactivity
  $effect(() => {
    const open = selectedImage != null;
    const folder = $currentFolder;
    if (!open || folder !== preloadedFolder) {
      preloadedImages.clear();
      preloadedFolder = open ? folder : null;
    }
    if (selectedImage) {
      imageLoaded = false;
      imageError = false;
      activeFilter = 'none';
      if (!untrack(() => zoomLocked)) {
        resetZoom();
      }
      preloadAdjacentImages();
      resetUITimer();
    }
    return () => clearTimeout(uiTimeoutRef);
  });

  /** How long to stay on the decoded preview before loading the original. */
  const FULL_RES_SETTLE_MS = 300;

  $effect(() => {
    const photo = selectedImage;
    if (!photo) {
      viewerSrc = '';
      blurSrc = null;
      probe('modal.close');
      return;
    }
    probe('modal.open', {
      name: photo.metadata.name,
      path: photo.path.slice(0, 80),
    });
    let cancelled = false;
    let revokeViewer = () => {};
    let swapTimer: ReturnType<typeof setTimeout> | undefined;
    // Monotonic display stage so a late preview apply cannot overwrite a
    // loaded original (preview apply is fire-and-forget relative to decode).
    const PREVIEW = 0;
    const FULL = 1;
    let stage = PREVIEW;

    // Blur placeholder: same-origin /@fs (or protocol). Never invoke→blob.
    blurSrc = gridThumbUrl(photo);

    const applySafe = (
      safe: { src: string; revoke: () => void },
      forStage: number,
    ) => {
      if (cancelled || forStage < stage) {
        safe.revoke();
        return;
      }
      revokeViewer();
      revokeViewer = safe.revoke;
      viewerSrc = safe.src;
      probe('modal.viewerSrc', {
        form: safe.src.slice(0, 64),
        via: safe.src.startsWith('blob:') ? 'invoke-blob' : 'url',
      });
    };

    const applyViewer = async (raw: string | null, forStage: number) => {
      if (!raw) {
        if (!cancelled && forStage >= stage) {
          viewerSrc = '';
          imageError = true;
          probeWarn('modal.viewerSrc.fail', { name: photo.metadata.name });
        }
        return;
      }
      try {
        applySafe(await webviewSafeImageSrc(raw), forStage);
      } catch (error) {
        if (cancelled || forStage < stage) return;
        imageError = true;
        probeWarn('modal.viewerSrc.fail', {
          name: photo.metadata.name,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    };

    // Swap to the original only after it decoded, so moving from the preview
    // never shows a blank frame.
    const applyOriginalAfterDecode = async (
      raw: string | null,
      forStage: number,
    ) => {
      if (!raw) return;
      try {
        const safe = await webviewSafeImageSrc(raw);
        if (cancelled || forStage < stage) {
          safe.revoke();
          return;
        }
        const probeImg = new Image();
        probeImg.onload = () => applySafe(safe, forStage);
        probeImg.onerror = () => safe.revoke();
        probeImg.src = safe.src;
      } catch {
        // Keep the preview on screen; a failed original is not an error state.
      }
    };

    const showOriginal = () => {
      stage = FULL;
      const ready = immediateViewerSrc(photo);
      if (ready) {
        void applyViewer(ready, FULL);
      } else {
        viewerSrc = '';
        void resolveViewerSrc(photo).then((src) => {
          if (!cancelled) void applyViewer(src, FULL);
        });
      }
    };

    if (prefersDecodedPreview(photo)) {
      void previewIsCached(photo).then(async (cached) => {
        if (cancelled) return;
        if (!cached) {
          // Cold preview: no reason to wait for one. Paint the original and
          // warm the preview for the next visit.
          showOriginal();
          warmViewerPreview(photo);
          return;
        }
        // Warm preview: paint the small WebP now, then bring in the original
        // once the frame is settled. Rapid arrow browsing stays on previews.
        // Await apply so the settle timer starts after the preview is on
        // screen, not after the cache check alone.
        await applyViewer(previewUrl(photo), PREVIEW);
        if (cancelled) return;
        swapTimer = setTimeout(() => {
          if (cancelled) return;
          stage = FULL;
          void applyOriginalAfterDecode(immediateViewerSrc(photo), FULL);
        }, FULL_RES_SETTLE_MS);
      });
    } else {
      showOriginal();
    }

    return () => {
      cancelled = true;
      if (swapTimer) clearTimeout(swapTimer);
      revokeViewer();
    };
  });

  $effect(() => {
    // Re-clamp when zoom, viewport box, or the loaded image dimensions change.
    const scale = zoomScale;
    const boxW = containerWidth;
    const boxH = containerHeight;
    const loaded = imageLoaded;
    const naturalW = imageWidth;
    const naturalH = imageHeight;
    if (scale && boxW && boxH && loaded && naturalW > 0 && naturalH > 0) {
      clampOffsets();
      showUI = true;
    }
  });

  $effect(() => {
    if (!selectedImage) return;
    setShortcutLayer('viewer', true);
    return () => setShortcutLayer('viewer', false);
  });
</script>

<svelte:window
  onkeydown={handleKeydown}
  onmousemove={handleWindowMouseMove}
  onmouseup={handleWindowMouseUp}
/>

{#if selectedImage}
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-3xl transition-colors duration-500"
    role="dialog"
    aria-modal="true"
    aria-label="Image preview"
    tabindex="-1"
    onclick={handleBackdropClick}
    onkeydown={handleKeydown}
    onmousemove={resetUITimer}
    onmouseleave={handleMouseLeave}
    in:fade={{ duration: 200 }}
    out:fade={{ duration: 150 }}
  >
    <!-- Close button & top controls -->
    <div
      class={`absolute right-4 top-4 z-20 transition-opacity duration-300 ${
        showUI ? 'opacity-100' : 'pointer-events-none opacity-0'
      }`}
    >
      <Button
        variant="ghost"
        size="icon"
        class="h-12 w-12 rounded-full bg-black/50 text-white hover:bg-black/70 focus:ring-2 focus:ring-white/50"
        onclick={onClose}
        aria-label="Close preview"
      >
        <X size={20} />
      </Button>
    </div>

    <!-- Main modal content -->
    <div
      class="relative flex h-full max-h-[95vh] w-full max-w-7xl flex-col bg-white/10"
      in:scaleTransition={{ duration: 200, start: 0.95 }}
      out:scaleTransition={{ duration: 150, start: 0.95 }}
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleKeydown}
      role="button"
      tabindex="0"
    >
      <!-- Image container -->
      <div
        bind:this={containerEl}
        bind:clientWidth={containerWidth}
        bind:clientHeight={containerHeight}
        onwheel={handleWheel}
        ontouchstart={handleTouchStart}
        ontouchmove={handleTouchMove}
        ontouchend={handleTouchEnd}
        class="relative flex flex-1 cursor-default select-none items-center justify-center overflow-hidden rounded-lg"
      >
        <!-- Loading spinner -->
        {#if viewerSrc && !imageLoaded && !imageError}
          <div
            class="absolute inset-0 flex items-center justify-center bg-black/20 backdrop-blur-sm"
          >
            <div
              class="h-12 w-12 animate-spin rounded-full border-b-2 border-white"
            ></div>
          </div>
        {/if}

        <!-- Error state -->
        {#if !viewerSrc || imageError}
          <div
            class="absolute inset-0 flex items-center justify-center bg-black/20 backdrop-blur-sm"
          >
            <div class="text-center text-white">
              <div class="mb-2 text-lg">
                {viewerSrc
                  ? 'Failed to load image'
                  : UNSUPPORTED_FORMAT_MESSAGE}
              </div>
              <div class="text-sm text-white/70">{fileName}</div>
            </div>
          </div>
        {/if}

        <!-- Thumbnail placeholder/fallback -->
        {#if blurSrc && viewerSrc && (!imageLoaded || imageError)}
          <img
            src={blurSrc}
            alt=""
            class={`absolute inset-0 h-full w-full rounded-lg object-contain blur-md transition-opacity duration-500 ${
              imageError ? 'opacity-50' : 'opacity-20'
            }`}
          />
        {/if}

        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- Main image. RAW files use the extracted preview JPEG. -->
        {#if viewerSrc}
          <img
            bind:this={imageEl}
            src={viewerSrc}
            alt={fileName}
            draggable="false"
            class={`relative z-10 max-h-full max-w-full rounded-lg object-contain shadow-2xl transition-opacity duration-300 ${
              imageLoaded
                ? cullFlag === 'rejected'
                  ? 'opacity-50'
                  : 'opacity-100'
                : 'opacity-0'
            } ${zoomScale > 1.0 ? 'cursor-grab' : 'cursor-default'} ${isDragging || isTouchDragging ? 'cursor-grabbing' : ''}`}
            style="filter: drop-shadow(0 25px 25px rgb(0 0 0 / 0.5)) {filterStyle
              ? ' ' + filterStyle
              : ''}; transform: translate({offsetX}px, {offsetY}px) scale({zoomScale}); transition: {isDragging ||
            isTouchDragging
              ? 'none'
              : 'transform 0.15s ease-out, filter 0.2s ease-in-out'}; transform-origin: center center;"
            onload={handleImageLoad}
            onerror={handleImageError}
            onmousedown={handleMouseDown}
            ondblclick={handleDoubleClick}
          />
        {/if}

        <!-- Info Panel Overlay -->
        <div
          class={`absolute bottom-0 right-0 top-0 z-30 w-72 transform overflow-y-auto border-l border-border bg-background/95 p-6 text-sm text-foreground shadow-2xl backdrop-blur-xl transition-transform duration-300 ease-in-out ${
            showInfo ? 'translate-x-0' : 'translate-x-full'
          }`}
        >
          <div
            class="mb-4 flex items-center justify-between border-b border-border pb-2"
          >
            <h3 class="flex items-center gap-2 text-lg font-semibold">
              <Info size={18} /> Info
            </h3>
            <Button
              variant="ghost"
              size="icon"
              class="h-8 w-8 text-muted-foreground hover:text-foreground"
              onclick={toggleInfo}
            >
              <X size={16} />
            </Button>
          </div>

          <div class="space-y-4">
            <div>
              <p
                class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
              >
                File Name
              </p>
              <p class="mt-1 break-words">{fileName}</p>
            </div>

            <div class="grid grid-cols-2 gap-4">
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  Size
                </p>
                <p class="mt-1">{formatBytes(selectedImage.metadata.size)}</p>
              </div>
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  Format
                </p>
                <p class="mt-1 capitalize">
                  {formatLabel(selectedImage)}
                </p>
              </div>
            </div>

            <div>
              <p
                class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
              >
                Resolution
              </p>
              <p class="mt-1">
                {#if selectedImage.exif?.width && selectedImage.exif?.height}
                  {selectedImage.exif.width} × {selectedImage.exif.height}
                {:else if imageLoaded && imageWidth > 0}
                  {imageWidth} × {imageHeight}
                {:else}
                  Loading...
                {/if}
              </p>
            </div>

            {#if selectedImage.exif?.camera}
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  Camera
                </p>
                <p class="mt-1">{selectedImage.exif.camera}</p>
              </div>
            {/if}

            {#if selectedImage.exif?.lens}
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  Lens
                </p>
                <p class="mt-1">{selectedImage.exif.lens}</p>
              </div>
            {/if}

            {#if selectedImage.exif?.focal_length || selectedImage.exif?.aperture || selectedImage.exif?.shutter || selectedImage.exif?.iso}
              <div class="grid grid-cols-2 gap-4">
                {#if selectedImage.exif?.focal_length}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                    >
                      Focal Length
                    </p>
                    <p class="mt-1">{selectedImage.exif.focal_length}</p>
                  </div>
                {/if}
                {#if selectedImage.exif?.aperture}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                    >
                      Aperture
                    </p>
                    <p class="mt-1">{selectedImage.exif.aperture}</p>
                  </div>
                {/if}
                {#if selectedImage.exif?.shutter}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                    >
                      Shutter
                    </p>
                    <p class="mt-1">{selectedImage.exif.shutter}</p>
                  </div>
                {/if}
                {#if selectedImage.exif?.iso}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                    >
                      ISO
                    </p>
                    <p class="mt-1">{selectedImage.exif.iso}</p>
                  </div>
                {/if}
              </div>
            {/if}

            {#if selectedImage.exif?.date}
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  Date Taken
                </p>
                <p class="mt-1">{selectedImage.exif.date}</p>
              </div>
            {/if}

            {#if selectedImage.exif?.orientation}
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  Orientation
                </p>
                <p class="mt-1">{selectedImage.exif.orientation}</p>
              </div>
            {/if}

            <div>
              <p
                class="text-xs font-medium uppercase tracking-wider text-muted-foreground"
              >
                Date Modified
              </p>
              <p class="mt-1">
                {new Intl.DateTimeFormat(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(new Date(selectedImage.metadata.modified * 1000))}
              </p>
            </div>
          </div>
        </div>
      </div>

      <!-- Floating Modal Controls (Pagination style) -->
      <ImageModalControls
        {showUI}
        {currentIndex}
        totalPhotos={photoSource.length}
        {canShowPrevious}
        {canShowNext}
        onPrevious={showPrevious}
        onNext={showNext}
        {zoomScale}
        {zoomDisplayLabel}
        {isOneToOne}
        {isFitted}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onResetZoom={resetZoom}
        onToggleZoomOneToOne={toggleZoomOneToOne}
        {zoomLocked}
        onToggleZoomLock={toggleZoomLock}
        {maxZoom}
        {activeFilter}
        onFilterChange={(f) => (activeFilter = f)}
        onResetAll={resetAll}
        {isFavourite}
        isRejected={cullFlag === 'rejected'}
        onToggleFavorite={toggleFavorite}
        onToggleReject={toggleReject}
        {showInfo}
        onToggleInfo={toggleInfo}
        onStartSlideshow={() => (isSlideshowOpen = true)}
      />

      <div
        class={`transition-opacity duration-300 ${
          showUI ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <div class="flex items-center justify-center gap-2">
          <Filename name={fileName} />
          {#if cullFlag === 'picked'}
            <span class="text-xs font-medium text-red-300">Picked</span>
          {:else if cullFlag === 'rejected'}
            <span class="text-xs font-medium text-white/60">Rejected</span>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

<SlideshowModal
  bind:open={isSlideshowOpen}
  photos={photoSource}
  startIndex={currentIndex}
  onClose={() => (isSlideshowOpen = false)}
/>

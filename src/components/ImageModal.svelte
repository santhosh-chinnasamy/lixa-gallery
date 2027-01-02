<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    prefersDecodedPreview,
    UNSUPPORTED_FORMAT_MESSAGE,
  } from '$lib/imageSource';
  import { LruCache, VIEWER_PRELOAD_LIMIT } from '$lib/lruCache';
  import { cn } from '$lib/utils';
  import { fade } from 'svelte/transition';
  import { onDestroy, tick, untrack } from 'svelte';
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
    labelFromKeyEvent,
    ratingFromKeyEvent,
    setShortcutLayer,
    shortcutHelpOpen,
    shortcutMatches,
  } from '$lib/shortcuts';
  import { labelSwatchClass, photoMarks } from '../stores/photoMarksStore';
  import {
    openPhotoContextMenu,
    photoContextMenu,
  } from '../stores/contextMenuStore';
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
  import type { CompareMode } from '$lib/compareModel';
  import Filename from './Filename.svelte';
  import Flag from '@lucide/svelte/icons/flag';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import X from '@lucide/svelte/icons/x';
  import Info from '@lucide/svelte/icons/info';
  import ImageModalControls from './ImageModalControls.svelte';
  import HistogramPanel from './HistogramPanel.svelte';
  import SlideshowModal from './SlideshowModal.svelte';
  import { page } from '$app/state';
  import {
    fetchPhotoClippingMask,
    fetchPhotoHistogram,
    type DecodedClippingMask,
  } from '$lib/histogram';
  import type {
    ColorLabel,
    HistogramData,
    PhotoMetadata,
  } from '../types/photo';
  import { t } from '$lib/i18n';

  // Props using Svelte 5 props rune
  let {
    selectedImage = $bindable(),
    onClose,
    photos: photosProp,
    onPickStackWinner = undefined,
    compareOpen = false,
    stackContextByPath = undefined,
    onOpenCompare = undefined,
    source = page.url.pathname === '/' || page.url.pathname === '/index.html'
      ? 'all'
      : 'favorites',
  }: {
    selectedImage: PhotoMetadata | null;
    onClose: () => void;
    photos?: PhotoMetadata[];
    onPickStackWinner?: (photo: PhotoMetadata) => { text: string } | null;
    compareOpen?: boolean;
    stackContextByPath?:
      | ((photo: PhotoMetadata) => {
          kind: 'burst' | 'duplicate' | 'bracket';
          position: number;
          total: number;
        } | null)
      | undefined;
    onOpenCompare?:
      | ((mode: CompareMode, photo: PhotoMetadata) => void)
      | undefined;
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
  const cullFlag = $derived<CullFlag>(
    selectedImage
      ? ($cullFlags.get(selectedImage.path) ?? 'unflagged')
      : 'unflagged',
  );
  const currentMarks = $derived(
    selectedImage ? $photoMarks.get(selectedImage.path) : undefined,
  );
  const fileName = $derived(selectedImage?.metadata.name);
  const currentStackContext = $derived(
    selectedImage && stackContextByPath
      ? stackContextByPath(selectedImage)
      : null,
  );
  let unreadableReason = $derived(
    selectedImage?.unreadable_reason?.trim() || null,
  );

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
  let lastSelectedPath: string | null = null;

  let showInfo = $state(false);
  let imageWidth = $state(0);
  let imageHeight = $state(0);
  let viewerSrc = $state('');

  // Histogram + highlight/shadow clipping. Bins are fetched lazily while the
  // info panel or the clipping overlay is on, and reset per photo.
  let showClipping = $state(false);
  let histogramData = $state<HistogramData | null>(null);
  let histogramLoading = $state(false);
  let histogramError = $state<string | null>(null);
  let histogramRequestId = 0;
  let histogramRequestedPath: string | null = null;
  let clippingMask = $state<DecodedClippingMask | null>(null);
  let clippingMaskRequestId = 0;
  let clippingMaskRequestedPath: string | null = null;
  let clippingCanvasEl = $state<HTMLCanvasElement | null>(null);
  let clippingBox = $state<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  let clippingPaintKey = '';

  let showUI = $state(true);
  let uiTimeoutRef: ReturnType<typeof setTimeout>;

  // Zoom, Pan, and Filter states
  let zoomScale = $state(1.0);
  let offsetX = $state(0);
  let offsetY = $state(0);
  let zoomLocked = $state(false);
  let isDragging = $state(false);
  let markFeedback = $state<{
    label: 'Picked' | 'Rejected' | 'Unflagged';
    kind: 'pick' | 'reject' | 'unflag';
  } | null>(null);
  let markFeedbackTimeout: ReturnType<typeof setTimeout> | undefined;
  let marksFeedback = $state<{
    text: string;
    label: ColorLabel | null;
  } | null>(null);
  let marksFeedbackTimeout: ReturnType<typeof setTimeout> | undefined;

  let imageEl = $state<HTMLImageElement | null>(null);
  let containerEl = $state<HTMLDivElement | null>(null);
  let infoPanelEl = $state<HTMLDivElement | null>(null);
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

  onDestroy(() => {
    if (markFeedbackTimeout) clearTimeout(markFeedbackTimeout);
    if (marksFeedbackTimeout) clearTimeout(marksFeedbackTimeout);
  });

  function mark(action: CullAction, advance: boolean) {
    if (!selectedImage) return;
    showMarkFeedback(action);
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
    if ($photoContextMenu.open) return;
    if (compareOpen) return;
    if (!selectedImage || isSlideshowOpen) return;
    if (isTextEntry(event.target)) return;
    if (get(shortcutHelpOpen) || event.defaultPrevented) return;

    if (shortcutMatches(event, 'zoom-in')) {
      event.preventDefault();
      event.stopPropagation();
      zoomIn();
      return;
    }
    if (shortcutMatches(event, 'zoom-out')) {
      event.preventDefault();
      event.stopPropagation();
      zoomOut();
      return;
    }
    if (shortcutMatches(event, 'zoom-reset')) {
      event.preventDefault();
      event.stopPropagation();
      resetZoom();
      return;
    }
    if (shortcutMatches(event, 'zoom-toggle')) {
      event.preventDefault();
      event.stopPropagation();
      toggleZoomOneToOne();
      return;
    }
    if (shortcutMatches(event, 'toggle-clipping')) {
      event.preventDefault();
      event.stopPropagation();
      showClipping = !showClipping;
      return;
    }
    const rating = ratingFromKeyEvent(event);
    if (rating !== null) {
      event.preventDefault();
      event.stopPropagation();
      void photoMarks.setRating(selectedImage.path, rating);
      showMarksFeedback(
        rating === 0 ? 'Rating cleared' : t('marks.rating', { count: rating }),
      );
      return;
    }
    const label = labelFromKeyEvent(event);
    if (label) {
      event.preventDefault();
      event.stopPropagation();
      const currentLabel = $photoMarks.get(selectedImage.path)?.label ?? null;
      const clearing = currentLabel === label;
      void photoMarks.toggleLabel(selectedImage.path, label);
      showMarksFeedback(
        clearing ? 'Label cleared' : labelName(label),
        clearing ? null : label,
      );
      return;
    }

    if (shortcutMatches(event, 'viewer-prev')) {
      event.preventDefault();
      event.stopPropagation();
      showPrevious();
      return;
    }
    if (shortcutMatches(event, 'viewer-next')) {
      event.preventDefault();
      event.stopPropagation();
      showNext();
      return;
    }
    if (onOpenCompare && shortcutMatches(event, 'compare')) {
      event.preventDefault();
      event.stopPropagation();
      onOpenCompare('compare', selectedImage);
      return;
    }
    if (onOpenCompare && shortcutMatches(event, 'burst-duel')) {
      event.preventDefault();
      event.stopPropagation();
      onOpenCompare('duel', selectedImage);
      return;
    }
    if (onOpenCompare && shortcutMatches(event, 'four-up')) {
      event.preventDefault();
      event.stopPropagation();
      onOpenCompare('fourup', selectedImage);
      return;
    }
    if (shortcutMatches(event, 'pick-stack-winner')) {
      event.preventDefault();
      event.stopPropagation();
      if (onPickStackWinner) {
        const result = onPickStackWinner(selectedImage);
        if (result?.text) {
          showMarksFeedback(result.text, null);
        }
      }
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
    if (shortcutMatches(event, 'info')) {
      event.preventDefault();
      event.stopPropagation();
      toggleInfo();
      return;
    }
    if (shortcutMatches(event, 'start-slideshow')) {
      event.preventDefault();
      event.stopPropagation();
      isSlideshowOpen = true;
      return;
    }
    if (shortcutMatches(event, 'close')) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
  }

  function pickStackWinnerFromHud() {
    if (!selectedImage || !onPickStackWinner) return;
    if (currentStackContext?.kind === 'bracket') return;
    const result = onPickStackWinner(selectedImage);
    if (result?.text) {
      showMarksFeedback(result.text, null);
    }
  }

  function togglePick() {
    if (selectedImage) mark('pick', true);
  }

  function toggleReject() {
    if (selectedImage) mark('reject', true);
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
      if (photo.unreadable_reason?.trim()) return;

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

  function handleStageContextMenu(event: MouseEvent) {
    if (!selectedImage) return;
    // Right-clicks inside the slide-out Info Panel keep the native menu so
    // EXIF text stays selectable/copyable.
    if (event.target instanceof Node && infoPanelEl?.contains(event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    showUI = true;
    clearTimeout(uiTimeoutRef);
    openPhotoContextMenu({
      x: event.clientX,
      y: event.clientY,
      photo: selectedImage,
      source: 'modal',
      triggerEl: containerEl,
    });
  }

  // Mouse Dragging handlers
  function handleMouseDown(e: MouseEvent) {
    if (e.button !== 0 || zoomScale <= 1.0) return;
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
      if (
        zoomScale === 1.0 &&
        !isDragging &&
        !isTouchDragging &&
        !($photoContextMenu.open && $photoContextMenu.source === 'modal')
      ) {
        showUI = false;
      }
    }, 2500);
  }

  function handleMouseLeave() {
    if ($photoContextMenu.open && $photoContextMenu.source === 'modal') return;
    clearTimeout(uiTimeoutRef);
    // Don't auto-hide UI if zoomed in
    if (zoomScale === 1.0) {
      showUI = false;
    }
  }

  // Effects for reactivity
  // Reset frame state only when the selected path actually changes. Source
  // refreshes (grouping mode, background materialization) must not clear
  // imageLoaded while viewerSrc stays the same, which would leave the
  // blurred placeholder + spinner stuck forever.
  $effect(() => {
    const path = selectedImage?.path ?? null;
    if (path !== lastSelectedPath) {
      if (path === null) {
        lastSelectedPath = null;
        preloadedImages.clear();
        preloadedFolder = null;
      } else {
        lastSelectedPath = path;
        imageLoaded = false;
        imageError = false;
        if (!untrack(() => zoomLocked)) {
          resetZoom();
        }
        resetUITimer();
      }
      // Invalidate anything still in flight for the previous frame.
      histogramRequestId += 1;
      histogramRequestedPath = null;
      histogramData = null;
      histogramError = null;
      histogramLoading = false;
      clippingMaskRequestId += 1;
      clippingMaskRequestedPath = null;
      clippingMask = null;
      clippingBox = null;
      clippingPaintKey = '';
    }
    return () => clearTimeout(uiTimeoutRef);
  });

  // The histogram is lazy: fetched only while the info panel or the clipping
  // overlay is on. The request id guards against fast arrow stepping painting
  // bins that belong to a frame the viewer already left.
  $effect(() => {
    const path = selectedImage?.path ?? null;
    const wanted = showInfo || showClipping;
    if (!path || !wanted || histogramRequestedPath === path) return;
    histogramRequestedPath = path;
    const requestId = ++histogramRequestId;
    histogramLoading = true;
    histogramError = null;
    void fetchPhotoHistogram(path)
      .then((data) => {
        if (requestId !== histogramRequestId) return;
        histogramData = data;
        histogramLoading = false;
      })
      .catch(() => {
        if (requestId !== histogramRequestId) return;
        histogramData = null;
        histogramRequestedPath = null;
        histogramError = t('viewer.histogramError');
        histogramLoading = false;
      });
  });

  // Fetch the clipping mask lazily while the overlay is visible. The mask is
  // computed by the Rust analysis pipeline, avoiding tainted-canvas
  // `getImageData` on the cross-origin loopback media server. The request id
  // guards against fast arrow stepping painting a previous frame's mask.
  $effect(() => {
    const path = selectedImage?.path ?? null;
    const ready = showClipping && imageLoaded && viewerSrc !== '';
    if (!path || !ready || clippingMaskRequestedPath === path) return;
    clippingMaskRequestedPath = path;
    const requestId = ++clippingMaskRequestId;
    void fetchPhotoClippingMask(path)
      .then((decoded) => {
        if (requestId !== clippingMaskRequestId) return;
        clippingMask = decoded;
      })
      .catch(() => {
        if (requestId !== clippingMaskRequestId) return;
        clippingMask = null;
        clippingMaskRequestedPath = null;
      });
  });

  // Keep the clipping overlay canvas aligned to the rendered image bounds,
  // including layout changes from window resizes or zoom.
  $effect(() => {
    const visible = showClipping && imageLoaded && viewerSrc !== '';
    const img = imageEl;
    if (!visible || !img) {
      clippingBox = null;
      return;
    }
    const measure = () => {
      const current = imageEl;
      if (!current) return;
      const width = current.clientWidth;
      const height = current.clientHeight;
      if (width <= 0 || height <= 0) return;
      clippingBox = {
        left: current.offsetLeft,
        top: current.offsetTop,
        width,
        height,
      };
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(img);
    if (containerEl) observer.observe(containerEl);
    return () => observer.disconnect();
  });

  // Paint the decoded mask when the canvas, mask, or overlay box changes.
  $effect(() => {
    const canvas = clippingCanvasEl;
    const mask = clippingMask;
    const box = clippingBox;
    if (!canvas || !box || !mask || mask.width <= 0 || mask.height <= 0) {
      // A fresh canvas (or none) always needs paint; drop the memo key.
      clippingPaintKey = '';
      return;
    }
    if (!showClipping || !imageLoaded) return;
    const paintKey = `${selectedImage?.path ?? ''}|${mask.width}x${mask.height}|${box.width}x${box.height}`;
    if (paintKey === clippingPaintKey) return;
    clippingPaintKey = paintKey;
    canvas.width = mask.width;
    canvas.height = mask.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(new ImageData(mask.rgba, mask.width, mask.height), 0, 0);
  });

  // Warm adjacent previews independently. Reading photoSource keeps this
  // effect reactive to source updates without disturbing the visible frame.
  $effect(() => {
    const photo = selectedImage;
    const folder = $currentFolder;
    const source = photoSource;

    if (!photo) {
      if (preloadedFolder !== null) {
        preloadedImages.clear();
        preloadedFolder = null;
      }
      return;
    }
    if (folder !== preloadedFolder) {
      preloadedImages.clear();
      preloadedFolder = folder;
    }
    if (source.length === 0) return;
    untrack(() => preloadAdjacentImages());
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
    if (unreadableReason) {
      viewerSrc = '';
      blurSrc = null;
      imageLoaded = false;
      imageError = false;
      return;
    }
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

  // Keep the viewer chrome visible while its context menu is open; the
  // auto-hide timer must not strand the menu over a blank loupe.
  $effect(() => {
    if ($photoContextMenu.open && $photoContextMenu.source === 'modal') {
      showUI = true;
      clearTimeout(uiTimeoutRef);
    }
  });
</script>

<svelte:window
  onkeydown={handleKeydown}
  onmousemove={handleWindowMouseMove}
  onmouseup={handleWindowMouseUp}
/>

{#if selectedImage}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="dark fixed inset-0 z-50 flex items-center justify-center bg-[var(--lx-bg-well)] p-0"
    role="dialog"
    aria-modal="true"
    aria-label={t('viewer.imagePreview')}
    tabindex="-1"
    onclick={handleBackdropClick}
    onmousemove={resetUITimer}
    onmouseleave={handleMouseLeave}
    in:fade={{ duration: 200 }}
    out:fade={{ duration: 150 }}
  >
    <!-- Close button: distinct from cull actions, only closes the viewer -->
    <button
      type="button"
      class={`absolute right-3 top-3 z-20 inline-flex h-8 w-8 items-center justify-center rounded-md border border-border bg-card/95 text-[var(--lx-fg)] transition-opacity duration-300 hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] ${
        showUI ? 'opacity-100' : 'pointer-events-none opacity-0'
      }`}
      onclick={onClose}
      aria-label="Close viewer (Esc)"
      title="Close viewer (Esc)"
    >
      <X size={16} />
    </button>

    <!-- Main modal content: full-bleed loupe stage -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="relative flex h-full w-full flex-col"
      onclick={(e) => e.stopPropagation()}
    >
      <!-- Image container -->
      <div
        bind:this={containerEl}
        tabindex="-1"
        bind:clientWidth={containerWidth}
        bind:clientHeight={containerHeight}
        onwheel={handleWheel}
        oncontextmenu={handleStageContextMenu}
        ontouchstart={handleTouchStart}
        ontouchmove={handleTouchMove}
        ontouchend={handleTouchEnd}
        class="relative flex flex-1 cursor-default select-none items-center justify-center overflow-hidden"
      >
        <!-- Loading spinner -->
        {#if viewerSrc && !imageLoaded && !imageError}
          <div class="absolute inset-0 flex items-center justify-center">
            <div
              class="h-12 w-12 animate-spin rounded-full border-2 border-border border-b-[var(--lx-fg)]"
            ></div>
          </div>
        {/if}

        <!-- Unreadable file state -->
        {#if unreadableReason}
          <div class="absolute inset-0 flex items-center justify-center p-6">
            <div
              class="flex max-w-md flex-col items-center gap-2 rounded-md border border-border bg-[var(--lx-bg-chrome)] px-6 py-4 text-center text-[var(--lx-fg)]"
            >
              <CircleAlert
                size={22}
                class="text-[var(--lx-fg-muted)]"
                aria-hidden="true"
              />
              <div class="text-base font-medium">
                {t('viewer.unreadableImage')}
              </div>
              <div class="break-all text-sm text-[var(--lx-fg-muted)]">
                {fileName}
              </div>
              <div class="break-words text-sm text-[var(--lx-fg-muted)]">
                {unreadableReason}
              </div>
            </div>
          </div>
        {/if}

        <!-- Error state -->
        {#if !unreadableReason && (!viewerSrc || imageError)}
          <div class="absolute inset-0 flex items-center justify-center">
            <div
              class="rounded-md border border-border bg-[var(--lx-bg-chrome)] px-6 py-4 text-center text-[var(--lx-fg)]"
            >
              <div class="mb-2 text-lg">
                {viewerSrc
                  ? 'Failed to load image'
                  : UNSUPPORTED_FORMAT_MESSAGE}
              </div>
              <div class="text-sm text-[var(--lx-fg-muted)]">{fileName}</div>
            </div>
          </div>
        {/if}

        <!-- Thumbnail placeholder/fallback -->
        {#if blurSrc && viewerSrc && (!imageLoaded || imageError)}
          <img
            src={blurSrc}
            alt=""
            class={`absolute inset-0 h-full w-full object-contain blur-md transition-opacity duration-500 ${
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
            class={`relative z-10 max-h-full max-w-full object-contain transition-opacity duration-300 ${
              imageLoaded
                ? cullFlag === 'rejected'
                  ? 'opacity-50'
                  : 'opacity-100'
                : 'opacity-0'
            } ${zoomScale > 1.0 ? 'cursor-grab' : 'cursor-default'} ${isDragging || isTouchDragging ? 'cursor-grabbing' : ''}`}
            style="transform: translate({offsetX}px, {offsetY}px) scale({zoomScale}); transition: {isDragging ||
            isTouchDragging
              ? 'none'
              : 'transform 0.15s ease-out'}; transform-origin: center center;"
            onload={handleImageLoad}
            onerror={handleImageError}
            onmousedown={handleMouseDown}
            ondblclick={handleDoubleClick}
          />
        {/if}

        <!-- Non-interactive highlight/shadow clipping overlay, aligned to the
             rendered image box and sharing its zoom/pan transform. -->
        {#if showClipping && imageLoaded && viewerSrc && clippingBox}
          <canvas
            bind:this={clippingCanvasEl}
            class="pointer-events-none absolute z-10"
            aria-hidden="true"
            style="left: {clippingBox.left}px; top: {clippingBox.top}px; width: {clippingBox.width}px; height: {clippingBox.height}px; transform: translate({offsetX}px, {offsetY}px) scale({zoomScale}); transition: {isDragging ||
            isTouchDragging
              ? 'none'
              : 'transform 0.15s ease-out'}; transform-origin: center center;"
          ></canvas>
        {/if}

        <!-- Persistent cull status badge (visible even when the HUD hides) -->
        {#if cullFlag === 'picked'}
          <div
            class="pointer-events-none absolute left-3 top-3 z-20 flex items-center gap-1.5 rounded-md border border-[var(--lx-pick)] bg-[var(--lx-pick)] px-2.5 py-1 text-xs font-medium text-[var(--lx-pick-fg)]"
          >
            <Flag size={13} class="fill-current" />
            Picked
          </div>
        {:else if cullFlag === 'rejected'}
          <div
            class="pointer-events-none absolute left-3 top-3 z-20 flex items-center gap-1.5 rounded-md border border-border bg-card/95 px-2.5 py-1 text-xs font-medium text-[var(--lx-fg-muted)]"
          >
            <X size={13} />
            Rejected
          </div>
        {/if}

        <!-- Brief centered feedback whenever a mark runs -->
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

        <!-- Info Panel Overlay -->
        <div
          bind:this={infoPanelEl}
          class={`absolute bottom-0 right-0 top-0 z-30 w-72 transform overflow-y-auto border-l border-border bg-[var(--lx-bg-chrome)] p-6 text-sm text-[var(--lx-fg)] transition-transform duration-300 ease-in-out ${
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
              class="h-8 w-8 text-[var(--lx-fg-muted)] hover:text-[var(--lx-fg)] focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
              aria-label={t('viewer.closeInfoPanel')}
              onclick={toggleInfo}
            >
              <X size={16} />
            </Button>
          </div>

          <div class="space-y-4">
            <HistogramPanel
              {histogramData}
              {histogramLoading}
              {histogramError}
              {showClipping}
              onToggleClipping={() => (showClipping = !showClipping)}
            />

            <div>
              <p
                class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
              >
                File Name
              </p>
              <p class="mt-1 break-words">{fileName}</p>
            </div>

            <div class="grid grid-cols-2 gap-4">
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                >
                  Size
                </p>
                <p class="mt-1">{formatBytes(selectedImage.metadata.size)}</p>
              </div>
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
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
                class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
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
                  class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                >
                  Camera
                </p>
                <p class="mt-1">{selectedImage.exif.camera}</p>
              </div>
            {/if}

            {#if selectedImage.exif?.lens}
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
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
                      class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                    >
                      Focal Length
                    </p>
                    <p class="mt-1">{selectedImage.exif.focal_length}</p>
                  </div>
                {/if}
                {#if selectedImage.exif?.aperture}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                    >
                      Aperture
                    </p>
                    <p class="mt-1">{selectedImage.exif.aperture}</p>
                  </div>
                {/if}
                {#if selectedImage.exif?.shutter}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                    >
                      Shutter
                    </p>
                    <p class="mt-1">{selectedImage.exif.shutter}</p>
                  </div>
                {/if}
                {#if selectedImage.exif?.iso}
                  <div>
                    <p
                      class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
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
                  class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                >
                  Date Taken
                </p>
                <p class="mt-1">{selectedImage.exif.date}</p>
              </div>
            {/if}

            {#if selectedImage.exif?.orientation}
              <div>
                <p
                  class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
                >
                  Orientation
                </p>
                <p class="mt-1">{selectedImage.exif.orientation}</p>
              </div>
            {/if}

            <div>
              <p
                class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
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

      <!-- Bottom HUD + filename: overlay so the image keeps 100% height -->
      <div
        class={`absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 flex-col items-center gap-1 transition-opacity duration-300 ${
          showUI ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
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
          isPicked={cullFlag === 'picked'}
          isRejected={cullFlag === 'rejected'}
          onTogglePick={togglePick}
          onToggleReject={toggleReject}
          onUnflag={() => mark('unflag', true)}
          rating={currentMarks?.rating ?? 0}
          colorLabel={currentMarks?.label ?? null}
          {showInfo}
          onToggleInfo={toggleInfo}
          {showClipping}
          onToggleClipping={() => (showClipping = !showClipping)}
          onStartSlideshow={() => (isSlideshowOpen = true)}
          stackContext={currentStackContext}
          onOpenCompareMode={onOpenCompare
            ? (mode) => {
                if (selectedImage) onOpenCompare(mode, selectedImage);
              }
            : undefined}
          onPickStackWinnerFromHud={pickStackWinnerFromHud}
        />

        <div
          class="flex items-center justify-center gap-2 rounded-md bg-black/65 px-2.5 py-1 text-white backdrop-blur-sm"
        >
          <Filename name={fileName} />
          {#if cullFlag === 'picked'}
            <span class="mt-2 text-xs font-medium text-[var(--lx-pick)]"
              >Picked</span
            >
          {:else if cullFlag === 'rejected'}
            <span class="mt-2 text-xs font-medium text-[var(--lx-fg-muted)]"
              >Rejected</span
            >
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

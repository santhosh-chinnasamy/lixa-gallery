<script lang="ts">
  import ImageCard from './ImageCard.svelte';
  import ImageModal from './ImageModal.svelte';
  import CompareOverlay from './CompareOverlay.svelte';
  import SlideshowModal from './SlideshowModal.svelte';
  import ControlBar from './ControlBar.svelte';
  import MoveRejectsModal from './modals/MoveRejectsModal.svelte';
  import type { MoveRejectsReport, PhotoMetadata } from '../types/photo';
  import type { CullAction } from '../lib/cull';
  import {
    projectPhotoOrder,
    remapOrder,
    type AppliedSort,
  } from '$lib/photoOrder';
  import { createVirtualizer } from '@tanstack/svelte-virtual';
  import { invoke } from '@tauri-apps/api/core';
  import { formatBytesCompact } from '$lib/formatBytes';
  import { immediateSubfolders } from '$lib/folderEmptyState';
  import { summarizeSubfolderProgress } from '$lib/recentSessions';
  import { GRID_CELL_PADDING_PX, computeGridLayout } from '$lib/gridLayout';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { get } from 'svelte/store';
  import {
    searchQuery,
    sortBy,
    sortOrder,
    photosRevision,
    gridSize,
    folderTree,
    currentFolder,
    cullFilter,
    cullFlags,
    autoAdvance,
    burstGapMs,
    expandedGroupIds,
    folderGeneration,
    groupingMode,
    pendingResumePhotoPath,
    folderSessions,
    photoHashes,
    photoHashesLoading,
    stacksOnly,
    groupingStats,
    updateFolderNodeStats,
    type FolderStats,
  } from '../stores/galleryStore';
  import { toasts } from '../stores/toastStore';
  import { t, tp } from '$lib/i18n';
  import {
    buildPhotoGroups,
    flattenVisibleGroups,
    planRejectRestOfGroup,
    type PhotoGroup,
  } from '$lib/photoGroups';
  import { initialCompareSelection, type CompareMode } from '$lib/compareModel';
  import { loadPath, loadSubfolder } from './common/ImageOperations';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import {
    isTextEntry,
    labelFromKeyEvent,
    ratingFromKeyEvent,
    setShortcutLayer,
    shortcutHelpOpen,
    shortcutMatches,
  } from '$lib/shortcuts';
  import {
    labelFilter,
    minRatingFilter,
    photoMarks,
  } from '../stores/photoMarksStore';

  let {
    photos = [],
    embedded = false,
    source = 'library',
  }: {
    photos: PhotoMetadata[];
    embedded?: boolean;
    source?: 'library' | 'favourites';
  } = $props();
  // Guard against a bad scan payload so the grid never receives a non-array.
  const photoList = $derived(Array.isArray(photos) ? photos : []);
  const fromFavourites = $derived(source === 'favourites');

  let selectedImage = $state<PhotoMetadata | null>(null);
  let isSlideshowOpen = $state(false);
  let showMoveRejectsModal = $state(false);
  let galleryContainer = $state<HTMLElement | null>(null);
  /** Stable grid width; ignore transient 0/tiny values that unmount the virtual row. */
  let containerWidth = $state(0);
  let activeIndex = $state(0);
  let focusCard = $state(false);
  let widthProbe = $state<HTMLElement | null>(null);

  const pickedCount = $derived(
    embedded
      ? 0
      : photoList.filter((photo) => $cullFlags.get(photo.path) === 'picked')
          .length,
  );

  const rejectedCount = $derived(
    embedded
      ? 0
      : photoList.filter((photo) => $cullFlags.get(photo.path) === 'rejected')
          .length,
  );

  // Bucket-scoped layout so scrollbar / sub-pixel jitter cannot flip
  // the column count, and rowHeight always covers the stretched card.
  const gridLayout = $derived(computeGridLayout(containerWidth, $gridSize));
  const columns = $derived(gridLayout.columns);
  const columnWidth = $derived(gridLayout.columnWidth);
  const rowHeight = $derived(gridLayout.rowHeight);

  let subfolders = $derived(immediateSubfolders($folderTree, $currentFolder));

  const subfolderPathsKey = $derived(
    subfolders.map((folder) => folder.path).join('\n'),
  );
  const folderTreeRootPath = $derived(
    $folderTree?.path ?? $currentFolder ?? null,
  );
  let refreshingSubfolderPaths = $state<ReadonlySet<string>>(new Set());

  // Sequentially refresh missing stats for immediate subfolders of an empty
  // parent so cards populate one by one without bursting SD/NAS reads. The
  // tracked dependencies are primitive path keys, so a stats update (which
  // changes the tree but not the paths) does not cancel the in-flight loop.
  $effect(() => {
    const folderKey = $currentFolder ?? '';
    const pathsKey = subfolderPathsKey;
    const rootPath = folderTreeRootPath;
    if (embedded || fromFavourites) return;
    if (photoList.length !== 0) return;
    if (!folderKey || !pathsKey || !rootPath) return;

    const foldersSnapshot = untrack(() => subfolders);
    const missing = foldersSnapshot.filter((folder) => !folder.stats);
    if (missing.length === 0) return;

    let cancelled = false;
    const setRefreshing = (folderPath: string, active: boolean) => {
      untrack(() => {
        const next = new Set(refreshingSubfolderPaths);
        if (active) next.add(folderPath);
        else next.delete(folderPath);
        refreshingSubfolderPaths = next;
      });
    };

    void (async () => {
      for (const folder of missing) {
        if (cancelled) break;
        setRefreshing(folder.path, true);
        try {
          const stats = await invoke<FolderStats>('refresh_folder_stats', {
            rootPath,
            folderPath: folder.path,
          });
          if (cancelled) break;
          if (stats) updateFolderNodeStats(folder.path, stats);
        } catch {
          // Background counting is best-effort; keep other cards loading.
        } finally {
          setRefreshing(folder.path, false);
        }
      }
    })();

    return () => {
      cancelled = true;
      untrack(() => {
        refreshingSubfolderPaths = new Set();
      });
    };
  });

  onMount(() => {
    void photoMarks.initialize();
  });

  // Last displayed order. Thumbnail patches keep it so the grid does not
  // localeCompare the whole folder on every batch.
  let orderedPhotos: PhotoMetadata[] | null = null;
  let appliedSort: AppliedSort | null = null;
  // Cached path → index map for the incoming list. Materialization batches
  // reuse it so a thumbnail patch is one pointer pass, not a full re-sort.
  let orderedIncomingIndex = new Map<string, number>();
  // The filtered input array the order was projected from. Identity is the
  // "order inputs unchanged" signal: patches mutate slots, not this array.
  let orderedIncoming: PhotoMetadata[] | null = null;
  // Cheap scroll key. Only a full re-projection can change membership/order;
  // thumbnail/EXIF patches take the remapOrder fast path and never re-scan.
  let lastOrderKey = '';
  let structureChanged = false;

  let processedPhotos = $derived.by(() => {
    // In-place thumbnail patches keep the photos array identity. This counter
    // is what makes the derived re-read those slots.
    void $photosRevision;
    let incoming = photoList;

    // Favourites already passes a curated list. Library cull/search must not
    // re-filter it (empty cullFlags + cull_filter=picked blanks the grid).
    if (!fromFavourites) {
      if ($cullFilter !== 'all') {
        incoming = incoming.filter((photo) => {
          const flag = $cullFlags.get(photo.path) ?? 'unflagged';
          return flag === $cullFilter;
        });
      }

      if ($searchQuery.trim()) {
        const q = $searchQuery.toLowerCase();
        incoming = incoming.filter((p) =>
          p.metadata.name.toLowerCase().includes(q),
        );
      }

      if ($minRatingFilter > 0) {
        incoming = incoming.filter(
          (photo) =>
            ($photoMarks.get(photo.path)?.rating ?? 0) >= $minRatingFilter,
        );
      }

      if ($labelFilter !== 'all') {
        incoming = incoming.filter(
          (photo) => $photoMarks.get(photo.path)?.label === $labelFilter,
        );
      }
    }

    const sortByNow = $sortBy;
    const sortOrderNow = $sortOrder;
    const orderUnchanged =
      orderedPhotos !== null &&
      incoming === orderedIncoming &&
      appliedSort?.sortBy === sortByNow &&
      appliedSort?.sortOrder === sortOrderNow;

    if (orderUnchanged) {
      const next = remapOrder(orderedPhotos!, incoming, orderedIncomingIndex);
      if (next !== orderedPhotos) orderedPhotos = next;
      structureChanged = false;
      return next;
    }

    const next = projectPhotoOrder(
      orderedPhotos,
      incoming,
      sortByNow,
      sortOrderNow,
      appliedSort,
    );
    if (next !== orderedPhotos) {
      orderedPhotos = next;
    }
    orderedIncomingIndex = new Map(
      incoming.map((photo, index) => [photo.path, index]),
    );
    orderedIncoming = incoming;
    appliedSort = { sortBy: sortByNow, sortOrder: sortOrderNow };
    const orderKey = next.map((photo) => photo.path).join('\n');
    structureChanged = orderKey !== lastOrderKey;
    if (structureChanged) lastOrderKey = orderKey;
    return next;
  });

  // Grouping only applies to the main library grid. When it is off,
  // displayedPhotos is the exact processedPhotos reference (no copy).
  const groupingActive = $derived(
    !fromFavourites && !embedded && $groupingMode !== 'off',
  );
  const groupedAll = $derived.by(() =>
    groupingActive
      ? buildPhotoGroups(processedPhotos, $groupingMode, $photoHashes, {
          burstGapMs: $burstGapMs,
          cullFlags: $cullFlags,
        })
      : [],
  );
  const grouped = $derived.by(() =>
    !groupingActive
      ? []
      : $stacksOnly
        ? groupedAll.filter((g) => g.members.length > 1)
        : groupedAll,
  );
  const entries = $derived.by(() =>
    groupingActive ? flattenVisibleGroups(grouped, $expandedGroupIds) : [],
  );
  const displayedPhotos = $derived.by(() =>
    groupingActive ? entries.map((entry) => entry.photo) : processedPhotos,
  );
  const burstStackCount = $derived(
    groupedAll.filter((group) => group.kind === 'burst').length,
  );
  const bracketCount = $derived(
    groupedAll.filter((group) => group.kind === 'bracket').length,
  );
  const duplicateStackCount = $derived(
    groupedAll.filter((group) => group.kind === 'duplicate').length,
  );
  const hashedCount = $derived.by(() => {
    let count = 0;
    for (const photo of photoList) {
      if ($photoHashes.has(photo.path)) count++;
    }
    return count;
  });

  $effect(() => {
    if (embedded || fromFavourites) return;
    groupingStats.set({
      burstStackCount,
      bracketCount,
      duplicateStackCount,
      hashedCount,
      totalCount: photoList.length,
      isHashing: $photoHashesLoading,
    });
  });

  onDestroy(() => {
    if (!embedded && !fromFavourites) {
      groupingStats.set({
        burstStackCount: 0,
        bracketCount: 0,
        duplicateStackCount: 0,
        hashedCount: 0,
        totalCount: 0,
        isHashing: false,
      });
    }
  });

  // Collapse any expanded stacks when the folder changes.
  $effect(() => {
    void $currentFolder;
    expandedGroupIds.clear();
  });

  // Load duplicate hashes immediately when duplicates mode is enabled
  // for a folder, and remember the thumbnail revision at load time so
  // the debounced refresh below does not duplicate this load.
  let lastHashLoadRevision = -1;
  $effect(() => {
    if (fromFavourites || embedded || $groupingMode !== 'duplicates') return;
    const folder = $currentFolder;
    if (!folder) return;
    const generation = $folderGeneration;
    lastHashLoadRevision = untrack(() => $photosRevision);
    void photoHashes.loadForFolder(folder, generation);
  });

  // Debounced refresh: newly materialized thumbnails bump
  // $photosRevision; schedule one reload 800ms after changes settle
  // while coverage is incomplete. Revisions seen during a load are
  // picked up when it finishes, without polling when nothing changes.
  $effect(() => {
    void $photosRevision;
    const loading = $photoHashesLoading;
    if (fromFavourites || embedded || $groupingMode !== 'duplicates') return;
    const folder = $currentFolder;
    if (!folder || loading) return;
    if (untrack(() => hashedCount >= photoList.length)) return;
    const revision = untrack(() => $photosRevision);
    if (revision === lastHashLoadRevision) return;
    lastHashLoadRevision = revision;
    const generation = untrack(() => $folderGeneration);
    const timer = setTimeout(() => {
      void photoHashes.loadForFolder(folder, generation);
    }, 800);
    return () => clearTimeout(timer);
  });

  function findGroupForPhoto(path: string): PhotoGroup | null {
    if (!groupingActive) return null;
    return (
      groupedAll.find((group) =>
        group.members.some((member) => member.path === path),
      ) ?? null
    );
  }

  function stackContextFor(photo: PhotoMetadata) {
    const group = findGroupForPhoto(photo.path);
    if (!group || group.members.length <= 1) return null;
    const memberIdx = group.members.findIndex(
      (member) => member.path === photo.path,
    );
    if (memberIdx < 0) return null;
    return {
      kind: group.kind as 'burst' | 'duplicate' | 'bracket',
      position: memberIdx + 1,
      total: group.members.length,
    };
  }

  let compareOpen = $state(false);
  let compareMode = $state<CompareMode>('compare');
  let comparePhotos = $state<PhotoMetadata[]>([]);
  let compareGroup = $state<PhotoGroup | null>(null);
  let compareGroupId = $state<string | null>(null);
  let compareLeftIndex = $state(0);
  let compareRightIndex = $state(1);

  const activeCompareGroup = $derived(
    compareGroupId
      ? (groupedAll.find((g) => g.id === compareGroupId) ?? compareGroup)
      : compareGroup,
  );

  function openCompare(nextMode: CompareMode, anchor?: PhotoMetadata) {
    const anchorPhoto = anchor ?? displayedPhotos[activeIndex];
    if (!anchorPhoto) return;
    const group = findGroupForPhoto(anchorPhoto.path);
    const sel = initialCompareSelection(anchorPhoto, group, displayedPhotos);
    if (sel.photos.length < 2) {
      toasts.show(t('compare.needTwoPhotos'), undefined, 'info');
      return;
    }
    comparePhotos = sel.photos;
    compareGroup = group && group.members.length > 1 ? group : null;
    compareGroupId = compareGroup?.id ?? null;
    compareLeftIndex = sel.leftIndex;
    compareRightIndex = sel.rightIndex;
    compareMode = nextMode;
    compareOpen = true;
  }

  function toggleStack(groupId: string) {
    expandedGroupIds.toggle(groupId);
  }

  function pickStackWinner(photo: PhotoMetadata): { text: string } | null {
    const group = findGroupForPhoto(photo.path);
    if (!group || group.members.length <= 1) return null;
    const plan = planRejectRestOfGroup(group, photo.path, $cullFlags);
    if (plan.blockedReason === 'bracket') {
      toasts.show(t('grouping.bracketProtected'), undefined, 'info');
      return null;
    }
    if (plan.changes.length === 0) return null;
    if (!cullFlags.applyChanges(plan.changes, 'pick stack winner')) {
      return null;
    }
    const text = tp(
      plan.rejectedAdded,
      'grouping.pickedAndRejected.one',
      'grouping.pickedAndRejected.other',
    );
    toasts.show(
      text,
      { label: t('grouping.undo'), run: () => cullFlags.undo() },
      'info',
    );
    return { text };
  }

  const handleImageClick = (photo: PhotoMetadata) => {
    const index = displayedPhotos.findIndex((item) => item.path === photo.path);
    if (index >= 0) activeIndex = index;
    selectedImage = photo;
  };

  const handleCloseModal = () => {
    selectedImage = null;
    focusCard = true;
  };

  // Rejected files moved on disk: reload cull flags (the backend relocates
  // them to the new paths) and rescan the open folder so moved photos leave
  // the grid. loadPath keeps the current folder, filter, and grouping state.
  async function handleMoveRejectsCompleted(_report: MoveRejectsReport) {
    await cullFlags.initialize();
    const folder = get(currentFolder);
    if (folder) await loadPath(folder, true, true);
  }

  function moveTo(index: number) {
    if (displayedPhotos.length === 0) return;
    const next = Math.max(0, Math.min(displayedPhotos.length - 1, index));
    activeIndex = next;
    focusCard = true;
    $virtualizer.scrollToIndex(next, { align: 'auto' });
  }

  function pageStride() {
    const rows = Math.max(
      1,
      Math.floor((galleryContainer?.clientHeight ?? rowHeight) / rowHeight),
    );
    return rows * columns;
  }

  function markActive(action: CullAction) {
    const index = activeIndex;
    const photo = displayedPhotos[index];
    if (!photo) return;
    const path = photo.path;
    const advance = get(autoAdvance);
    void cullFlags.apply(path, action, { toggle: !advance });
    if (!advance) return;
    if (displayedPhotos[index]?.path === path) {
      if (index < displayedPhotos.length - 1) moveTo(index + 1);
      return;
    }
    if (displayedPhotos.length > 0) {
      void tick().then(() => {
        if (displayedPhotos.length > 0) {
          moveTo(Math.min(index, displayedPhotos.length - 1));
        }
      });
    }
  }

  function onGridKeydown(event: KeyboardEvent) {
    if (compareOpen) return;
    if (isTextEntry(event.target)) return;
    if (get(shortcutHelpOpen)) return;
    if (showMoveRejectsModal) return;
    if (selectedImage || isSlideshowOpen) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (displayedPhotos.length === 0) return;

    const rating = ratingFromKeyEvent(event);
    if (rating !== null) {
      const photo = displayedPhotos[activeIndex];
      if (photo) {
        event.preventDefault();
        void photoMarks.setRating(photo.path, rating);
      }
      return;
    }
    const label = labelFromKeyEvent(event);
    if (label) {
      const photo = displayedPhotos[activeIndex];
      if (photo) {
        event.preventDefault();
        void photoMarks.toggleLabel(photo.path, label);
      }
      return;
    }

    if (shortcutMatches(event, 'move-right')) {
      event.preventDefault();
      moveTo(activeIndex + 1);
    } else if (shortcutMatches(event, 'move-left')) {
      event.preventDefault();
      moveTo(activeIndex - 1);
    } else if (shortcutMatches(event, 'move-down')) {
      event.preventDefault();
      moveTo(activeIndex + columns);
    } else if (shortcutMatches(event, 'move-up')) {
      event.preventDefault();
      moveTo(activeIndex - columns);
    } else if (shortcutMatches(event, 'home')) {
      event.preventDefault();
      moveTo(0);
    } else if (shortcutMatches(event, 'end')) {
      event.preventDefault();
      moveTo(displayedPhotos.length - 1);
    } else if (shortcutMatches(event, 'page-down')) {
      event.preventDefault();
      moveTo(activeIndex + pageStride());
    } else if (shortcutMatches(event, 'page-up')) {
      event.preventDefault();
      moveTo(activeIndex - pageStride());
    } else if (shortcutMatches(event, 'open-viewer')) {
      event.preventDefault();
      const photo = displayedPhotos[activeIndex];
      if (photo) selectedImage = photo;
    } else if (shortcutMatches(event, 'toggle-stack')) {
      event.preventDefault();
      if (groupingActive) {
        const entry = entries[activeIndex];
        if (entry && entry.stackSize > 1) {
          toggleStack(entry.group.id);
        }
      }
    } else if (shortcutMatches(event, 'compare')) {
      event.preventDefault();
      openCompare('compare');
    } else if (shortcutMatches(event, 'burst-duel')) {
      event.preventDefault();
      openCompare('duel');
    } else if (shortcutMatches(event, 'four-up')) {
      event.preventDefault();
      openCompare('fourup');
    } else if (shortcutMatches(event, 'pick-stack-winner')) {
      event.preventDefault();
      const photo = displayedPhotos[activeIndex];
      if (photo) pickStackWinner(photo);
    } else if (shortcutMatches(event, 'pick')) {
      event.preventDefault();
      markActive('pick');
    } else if (shortcutMatches(event, 'reject')) {
      event.preventDefault();
      markActive('reject');
    } else if (shortcutMatches(event, 'unflag')) {
      event.preventDefault();
      markActive('unflag');
    } else if (shortcutMatches(event, 'start-slideshow')) {
      event.preventDefault();
      isSlideshowOpen = true;
    }
  }

  // Initialize the head-less virtualizer instance
  let virtualizer = createVirtualizer({
    count: 0,
    getScrollElement: () => null,
    estimateSize: () => 100,
  });

  // Width from a short probe (not the tall virtual content). Rapid scroll on
  // WebKit used to flicker bind:clientWidth → containerWidth < 48 → unmount
  // every card, leaving the virtualizer range stuck on one empty row.
  $effect(() => {
    const el = widthProbe;
    if (!el || typeof ResizeObserver === 'undefined') return;

    const applyWidth = (next: number) => {
      untrack(() => {
        if (next > 48) {
          if (Math.abs(next - containerWidth) >= 1) containerWidth = next;
          return;
        }
        // Ignore transient collapse; keep last good width for columns/layout.
      });
    };

    applyWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      applyWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  // Keep options in sync without subscribing to the virtualizer store.
  // `$virtualizer.setOptions` notifies the store (onChange → writable.set),
  // which would re-run this effect forever and freeze the UI.
  // Also skip no-op updates: measure() can nudge width → columns → effect,
  // which pegged WebKit when Favourites rendered ~100+ cards.
  let lastVirtualOpts = {
    count: -1,
    size: -1,
    lanes: -1,
    hasEl: false,
    rowHeight: -1,
  };
  let measureRaf = 0;

  function scheduleMeasure() {
    if (measureRaf) cancelAnimationFrame(measureRaf);
    measureRaf = requestAnimationFrame(() => {
      measureRaf = 0;
      get(virtualizer).measure();
    });
  }

  $effect(() => {
    const count = displayedPhotos.length;
    const el = galleryContainer;
    const size = $gridSize;
    const lanes = columns;
    const rowHeightPx = Math.ceil(rowHeight);
    const hasEl = !!el;
    const overscan = embedded ? 2 : 4;

    untrack(() => {
      const prev = lastVirtualOpts;
      if (
        prev.count === count &&
        prev.size === size &&
        prev.lanes === lanes &&
        prev.hasEl === hasEl &&
        prev.rowHeight === rowHeightPx
      ) {
        return;
      }

      const lanesOnly =
        prev.count === count &&
        prev.size === size &&
        prev.hasEl === hasEl &&
        prev.lanes !== lanes;

      const rowHeightOnly =
        prev.count === count &&
        prev.size === size &&
        prev.hasEl === hasEl &&
        prev.lanes === lanes &&
        prev.rowHeight !== rowHeightPx;

      lastVirtualOpts = { count, size, lanes, hasEl, rowHeight: rowHeightPx };

      const api = get(virtualizer);
      api.setOptions({
        count,
        getScrollElement: () => el,
        estimateSize: () => rowHeightPx,
        overscan,
        lanes,
      });
      if (!el || count === 0) return;

      if (lanesOnly || rowHeightOnly) {
        scheduleMeasure();
      } else {
        queueMicrotask(() => api.measure());
      }
    });

    return () => {
      if (measureRaf) {
        cancelAnimationFrame(measureRaf);
        measureRaf = 0;
      }
    };
  });

  // After fast front/back scroll, WebKit can leave getVirtualItems() empty or
  // stuck on a single row while total size stays huge. Remeasure on settle.
  $effect(() => {
    const el = galleryContainer;
    if (!el) return;

    let settleTimer = 0;
    const recover = () => {
      const api = get(virtualizer);
      const count = untrack(() => displayedPhotos.length);
      if (count === 0) return;
      const visible = api.getVirtualItems().length;
      const rowH = untrack(() => Math.ceil(rowHeight));
      const viewportRows = Math.max(
        1,
        Math.ceil(el.clientHeight / Math.max(rowH, 1)),
      );
      const lanes = untrack(() => columns);
      // One stuck row (screenshot symptom) is ~lanes items; a healthy
      // viewport should paint roughly viewportRows * lanes (+ overscan).
      const expectedMin = Math.min(
        count,
        Math.max(lanes + 1, viewportRows * lanes),
      );
      if (visible === 0) {
        // Fully blank grid: remeasure + resync scroll offset (stale offset → blank grid).
        const top = el.scrollTop;
        api.measure();
        api.scrollToOffset(top);
      } else if (visible < expectedMin) {
        // Short row only: remeasure without forcing a scroll offset resync.
        api.measure();
      }
    };

    const onScroll = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = window.setTimeout(recover, 200);
    };
    const onScrollEnd = () => recover();

    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('scrollend', onScrollEnd);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('scrollend', onScrollEnd);
      if (settleTimer) clearTimeout(settleTimer);
    };
  });

  // Reset only when displayed membership/order changes. Thumbnail and EXIF
  // patches stay on remapOrder; no key is rebuilt on thumbnail batches.
  $effect(() => {
    // processedPhotos triggers this effect; reset only on a full re-projection
    // whose displayed path order actually changed. No key is rebuilt here.
    void processedPhotos;
    if (!structureChanged) return;
    structureChanged = false;
    activeIndex = 0;
    const el = galleryContainer;
    if (el) {
      el.scrollTo({ top: 0 });
      untrack(() => {
        const api = get(virtualizer);
        queueMicrotask(() => api.measure());
      });
    }
  });

  $effect(() => {
    const length = displayedPhotos.length;
    if (length === 0) {
      activeIndex = 0;
      return;
    }
    if (activeIndex > length - 1) activeIndex = length - 1;
  });

  $effect(() => {
    if (!focusCard || selectedImage || isSlideshowOpen || compareOpen) return;
    if (displayedPhotos.length === 0) {
      focusCard = false;
      return;
    }
    const index = activeIndex;
    const api = untrack(() => get(virtualizer));
    const rendered = api.getVirtualItems().some((item) => item.index === index);
    if (!rendered) {
      api.scrollToIndex(index, { align: 'auto' });
      return;
    }
    tick().then(() => {
      const el = galleryContainer?.querySelector<HTMLElement>(
        `[data-gallery-index="${index}"]`,
      );
      el?.focus({ preventScroll: true });
      focusCard = false;
    });
  });

  $effect(() => {
    if (!selectedImage) return;
    const index = displayedPhotos.findIndex(
      (photo) => photo.path === selectedImage?.path,
    );
    if (index >= 0) activeIndex = index;
  });

  $effect(() => {
    if (embedded || fromFavourites) return;
    setShortcutLayer('grid', true);
    return () => setShortcutLayer('grid', false);
  });

  // Resume the last viewed photo once the restored session's list is ready.
  $effect(() => {
    if (embedded || fromFavourites) return;
    const pending = $pendingResumePhotoPath;
    if (!pending) return;
    if (
      photoList.length > 0 &&
      !photoList.some((photo) => photo.path === pending)
    ) {
      pendingResumePhotoPath.set(null);
      return;
    }
    const index = displayedPhotos.findIndex((photo) => photo.path === pending);
    if (index < 0) return;
    activeIndex = index;
    pendingResumePhotoPath.set(null);
    queueMicrotask(() => {
      const api = get(virtualizer);
      api.scrollToIndex(index, { align: 'center' });
    });
    if (!selectedImage && !isSlideshowOpen) focusCard = true;
  });

  // Persist folder position, filter/sort, and progress with a short debounce.
  $effect(() => {
    if (embedded || fromFavourites) return;
    if ($pendingResumePhotoPath) return;
    const folder = $currentFolder;
    if (!folder || photoList.length === 0) return;
    const totalCount = photoList.length;
    const index = activeIndex;
    const list = displayedPhotos;
    const filter = $cullFilter;
    const by = $sortBy;
    const order = $sortOrder;
    const picked = pickedCount;
    const rejected = rejectedCount;
    folderSessions.saveCurrent({
      lastPhotoPath: list[index]?.path ?? null,
      filter,
      sortBy: by,
      sortOrder: order,
      pickedCount: picked,
      rejectedCount: rejected,
      totalCount,
    });
  });

  $effect(() => {
    if (embedded || fromFavourites) return;
    const onBeforeUnload = () => folderSessions.flush();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      folderSessions.flush();
    };
  });
</script>

<svelte:window onkeydown={onGridKeydown} />

<div
  class="relative flex h-full flex-col overflow-hidden"
  style="--grid-item-size: {$gridSize}px"
>
  {#if !embedded}
    <ControlBar
      onStartSlideshow={() => (isSlideshowOpen = true)}
      canStartSlideshow={displayedPhotos.length > 0}
      photoCount={photoList.length}
      {pickedCount}
      onMoveRejects={() => (showMoveRejectsModal = true)}
      {rejectedCount}
    />
  {/if}
  <main
    class="custom-scrollbar flex-1 overflow-y-auto"
    bind:this={galleryContainer}
  >
    <div class={embedded ? 'h-full p-2' : 'h-full p-2 lg:p-3'}>
      <!-- Width probe: short element so scroll cannot zero clientWidth. -->
      <div
        bind:this={widthProbe}
        class="h-0 w-full overflow-hidden"
        aria-hidden="true"
      ></div>
      {#if displayedPhotos.length === 0}
        <div class="flex h-full min-h-[400px] items-center justify-center">
          {#if photoList.length === 0 && subfolders.length > 0}
            <div
              class="animate-in fade-in slide-in-from-bottom-4 w-full max-w-lg duration-700"
            >
              <div class="mb-6 text-center">
                <div class="mb-2 text-lg font-medium text-foreground">
                  No photos in this folder
                </div>
                <p class="text-sm text-muted-foreground">
                  There are no supported images here. Open a subfolder to find
                  them.
                </p>
              </div>
              <div class="space-y-2">
                {#each subfolders as folder (folder.path)}
                  {@const progress = folder.stats
                    ? summarizeSubfolderProgress(
                        folder.path,
                        folder.stats.frame_count,
                        $cullFlags,
                      )
                    : null}
                  <button
                    type="button"
                    class="group flex w-full flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left text-card-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                    onclick={() => loadSubfolder(folder.path)}
                  >
                    <span
                      class="flex w-full items-center justify-between gap-3"
                    >
                      <span class="flex min-w-0 items-center gap-2">
                        <FolderIcon
                          size={18}
                          class="shrink-0 text-muted-foreground"
                        />
                        <span
                          class="truncate text-sm font-medium text-foreground"
                        >
                          {folder.name}
                        </span>
                      </span>
                      <ChevronRightIcon
                        size={18}
                        class="shrink-0 text-muted-foreground transition-transform group-hover:translate-x-1"
                      />
                    </span>
                    {#if folder.stats}
                      {#if folder.stats.frame_count === 0 && folder.has_children}
                        <span class="text-xs text-muted-foreground">
                          {t('home.openToCountSubfolders')}
                        </span>
                      {:else}
                        <span
                          class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground"
                        >
                          <span>
                            {tp(
                              folder.stats.frame_count,
                              'home.frameCount.one',
                              'home.frameCount.other',
                            )}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {tp(
                              folder.stats.file_count,
                              'home.fileCount.one',
                              'home.fileCount.other',
                            )}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span class="tabular-nums">
                            {formatBytesCompact(folder.stats.total_bytes)}
                          </span>
                          {#if folder.stats.pair_count > 0}
                            <span aria-hidden="true">·</span>
                            <span>
                              {t('home.pairCount', {
                                count: folder.stats.pair_count,
                              })}
                            </span>
                          {/if}
                          {#if folder.stats.heic_count > 0}
                            <span aria-hidden="true">·</span>
                            <span>
                              {t('home.heicCount', {
                                count: folder.stats.heic_count,
                              })}
                            </span>
                          {/if}
                        </span>
                      {/if}
                    {:else if refreshingSubfolderPaths.has(folder.path)}
                      <span class="text-xs text-muted-foreground">
                        {t('folder.counting')}
                      </span>
                    {/if}
                    {#if folder.stats && folder.stats.frame_count > 0 && progress}
                      <span
                        class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground"
                      >
                        <span class="tabular-nums">
                          {t('home.picksCount', { count: progress.picks })}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span class="tabular-nums">
                          {t('home.rejectsCount', {
                            count: progress.rejects,
                          })}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span class="tabular-nums">
                          {t('home.unflaggedCount', {
                            count: progress.unflagged,
                          })}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span class="font-medium tabular-nums text-foreground">
                          {t('home.culledPercent', {
                            percent: progress.culledPercent ?? 0,
                          })}
                        </span>
                      </span>
                    {/if}
                  </button>
                {/each}
              </div>
            </div>
          {:else}
            <div
              class="animate-in fade-in slide-in-from-bottom-4 text-center text-muted-foreground duration-700"
            >
              <div class="mb-2 text-lg font-medium">No results found</div>
              <p class="text-sm">
                {#if photoList.length === 0}
                  This directory doesn't appear to contain any supported files.
                {:else}
                  No files match your current search and filter criteria.
                {/if}
              </p>
            </div>
          {/if}
        </div>
      {:else}
        <div
          class="relative w-full"
          style="height: {$virtualizer.getTotalSize()}px;"
        >
          {#each $virtualizer.getVirtualItems() as virtualItem (virtualItem.key)}
            {@const photo = displayedPhotos[virtualItem.index]}
            {@const entry = groupingActive
              ? entries[virtualItem.index]
              : undefined}
            <div
              style="position: absolute; top: 0; left: 0; transform: translateY({virtualItem.start}px) translateX({virtualItem.lane *
                columnWidth}px); width: {columnWidth}px; height: {virtualItem.size}px; padding: {GRID_CELL_PADDING_PX}px; display: flex; justify-content: center; contain: layout style paint;"
            >
              <div
                style="width: 100%; max-width: calc(var(--grid-item-size) * 1.5);"
              >
                {#if photo && columnWidth > 0}
                  <ImageCard
                    {photo}
                    contextSource={fromFavourites ? 'picks' : 'grid'}
                    tabindex={virtualItem.index === activeIndex ? 0 : -1}
                    isActive={virtualItem.index === activeIndex}
                    galleryIndex={virtualItem.index}
                    {handleImageClick}
                    isVisible={true}
                    stackSize={entry?.stackSize ?? 1}
                    stackKind={entry && entry.group.kind !== 'single'
                      ? entry.group.kind
                      : undefined}
                    stackExpanded={entry?.isExpandedMember ?? false}
                    stackPosition={entry?.stackPosition ?? 1}
                    stackPickedCount={entry?.group.pickedCount ?? 0}
                    stackRejectedCount={entry?.group.rejectedCount ?? 0}
                    onToggleStack={entry && entry.stackSize > 1
                      ? () => toggleStack(entry.group.id)
                      : undefined}
                  />
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </main>
</div>

<ImageModal
  bind:selectedImage
  photos={displayedPhotos}
  onPickStackWinner={groupingActive ? pickStackWinner : undefined}
  {compareOpen}
  stackContextByPath={groupingActive ? stackContextFor : undefined}
  onOpenCompare={openCompare}
  onClose={handleCloseModal}
/>

<CompareOverlay
  bind:open={compareOpen}
  bind:mode={compareMode}
  photos={comparePhotos}
  group={activeCompareGroup}
  initialLeftIndex={compareLeftIndex}
  initialRightIndex={compareRightIndex}
  onClose={() => (compareOpen = false)}
  onOpenLoupe={(photo) => {
    compareOpen = false;
    selectedImage = photo;
  }}
  onPickStackWinner={groupingActive ? pickStackWinner : undefined}
/>

<SlideshowModal
  bind:open={isSlideshowOpen}
  photos={displayedPhotos}
  startIndex={activeIndex}
  onClose={() => (isSlideshowOpen = false)}
/>

<MoveRejectsModal
  bind:open={showMoveRejectsModal}
  folderRoot={$currentFolder ?? ''}
  onCompleted={handleMoveRejectsCompleted}
  onClose={() => (showMoveRejectsModal = false)}
/>

<style>
  .custom-scrollbar::-webkit-scrollbar {
    width: 6px;
  }
  .custom-scrollbar::-webkit-scrollbar-track {
    background: transparent;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb {
    background: rgba(0, 0, 0, 0.1);
    border-radius: 10px;
  }
  :global(.dark) .custom-scrollbar::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.1);
  }
</style>

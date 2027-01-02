<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import TrashIcon from '@lucide/svelte/icons/trash-2';
  import FlagIcon from '@lucide/svelte/icons/flag';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import LayersIcon from '@lucide/svelte/icons/layers';
  import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import FolderOutputIcon from '@lucide/svelte/icons/folder-output';
  import Play from '@lucide/svelte/icons/play';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import { invoke } from '@tauri-apps/api/core';
  import { listen, type UnlistenFn } from '@tauri-apps/api/event';
  import { onDestroy, onMount, tick } from 'svelte';
  import Gallery from '../../components/Gallery.svelte';
  import ImageCard from '../../components/ImageCard.svelte';
  import ImageModal from '../../components/ImageModal.svelte';
  import SlideshowModal from '../../components/SlideshowModal.svelte';
  import { error as logError } from '$lib/logger';
  import {
    describeExportError,
    exportFavorites,
    loadPath,
  } from '../../components/common/ImageOperations';
  import KeyboardShortcuts from '../../components/common/KeyboardShortcuts.svelte';
  import ConfirmationModal from '../../components/modals/ConfirmationModal.svelte';
  import ExportModal from '../../components/modals/ExportModal.svelte';
  import ExportResultModal from '../../components/modals/ExportResultModal.svelte';
  import MoveRejectsModal from '../../components/modals/MoveRejectsModal.svelte';
  import {
    favorites,
    currentFolder,
    cullFlags,
    favouriteScope,
    favouritePhotos,
    favouriteFolderGroups,
    isLoadingFavourites,
    currentFolderFavoritesCount,
    refreshFavourites,
  } from '../../stores/galleryStore';
  import type { ExportReport, PhotoMetadata } from '../../types/photo';
  import type { ExportRequestOptions } from '$lib/exportOptions';
  import {
    isTextEntry,
    setShortcutLayer,
    shortcutHelpOpen,
    shortcutMatches,
  } from '$lib/shortcuts';
  import { probe, startProbeSession } from '$lib/debugProbe';
  import { folderDisplayName, isPathInsideFolder } from '../../lib/pathMatch';
  import { get } from 'svelte/store';
  import { t, tp } from '$lib/i18n';

  let exportStatus = $state('');
  let isExporting = $state(false);
  let unlistenExport: UnlistenFn | null = null;
  let stopRequested = false;
  let showExportResult = $state(false);
  let exportResultReport = $state<ExportReport | null>(null);
  let exportResultDestination = $state('');
  let exportResultMode = $state<'copy' | 'move'>('copy');
  let exportResultFreeSpaceBytes = $state<number | null>(null);
  let exportResultFreeSpaceLabel = $state('');

  function stopExportListener() {
    const stop = unlistenExport;
    unlistenExport = null;
    stop?.();
  }

  onDestroy(() => {
    const exporting = isExporting;
    stopRequested = true;
    stopExportListener();
    if (exporting) {
      invoke('cancel_export').catch((error) => {
        console.error('Failed to cancel export:', error);
      });
    }
  });

  async function requestStopExport() {
    stopRequested = true;
    exportStatus = t('picks.stoppingAfterCurrentFile');
    try {
      await invoke('cancel_export');
    } catch (error) {
      console.error('Failed to cancel export:', error);
    }
  }
  let showClearAllConfirmation = $state(false);
  let showClearFolderConfirmation = $state(false);
  let showExportModal = $state(false);
  let showMoveRejectsModal = $state(false);
  let isSlideshowOpen = $state(false);
  let showPicksMenu = $state(false);
  let picksMenuRoot = $state<HTMLElement | null>(null);
  let picksTriggerBtn = $state<HTMLButtonElement | null>(null);
  let picksMenuItemBtn = $state<HTMLButtonElement | null>(null);

  // Specific folder targeted for quick export (null = use modal's general scope)
  let exportTargetFolder = $state<string | null>(null);
  let collapsedFolders = $state<Set<string>>(new Set());
  let selectedModalImage = $state<PhotoMetadata | null>(null);
  let modalGroupPath = $state<string | null>(null);
  let activeGroupPhotoPath = $state<string | null>(null);
  let lastModalIndex = 0;

  // All Folders groups filtered against the picked set so unflagging (or
  // rejecting) a photo removes it from the page immediately, without a
  // refreshFavourites() reload.
  const visibleFolderGroups = $derived.by(() =>
    $favouriteFolderGroups
      .map((group) => {
        const photos = group.photos.filter((p) => $favorites.has(p.path));
        return { ...group, photos, count: photos.length };
      })
      .filter((group) => group.photos.length > 0),
  );

  // Flattened photos of expanded groups, in display order: the list the
  // All Folders keyboard navigation walks.
  const visibleGroupPhotos = $derived.by(() => {
    const entries: { photo: PhotoMetadata; folderPath: string }[] = [];
    for (const group of visibleFolderGroups) {
      if (collapsedFolders.has(group.folder_path)) continue;
      for (const photo of group.photos) {
        entries.push({ photo, folderPath: group.folder_path });
      }
    }
    return entries;
  });

  const visibleGroupIndexByPath = $derived(
    new Map(
      visibleGroupPhotos.map((entry, index) => [entry.photo.path, index]),
    ),
  );

  const effectiveActiveGroupPhotoPath = $derived.by(() => {
    if (visibleGroupPhotos.length === 0) return null;
    if (
      activeGroupPhotoPath &&
      visibleGroupPhotos.some(
        (entry) => entry.photo.path === activeGroupPhotoPath,
      )
    ) {
      return activeGroupPhotoPath;
    }
    return visibleGroupPhotos[0].photo.path;
  });

  // Reactive on purpose: unflagging inside the viewer must drop the photo
  // from the modal list instead of leaving a stale snapshot behind.
  const modalPhotos = $derived.by(() => {
    if (!modalGroupPath) return [];
    return (
      visibleFolderGroups.find((group) => group.folder_path === modalGroupPath)
        ?.photos ?? []
    );
  });

  $effect(() => {
    if (!selectedModalImage || !modalGroupPath) return;
    const selectedPath = selectedModalImage.path;
    const index = modalPhotos.findIndex((photo) => photo.path === selectedPath);
    if (index >= 0) {
      lastModalIndex = index;
      return;
    }
    // The open photo left the favourites (unflagged/rejected in the viewer).
    if (modalPhotos.length === 0) {
      selectedModalImage = null;
      modalGroupPath = null;
      lastModalIndex = 0;
      return;
    }
    selectedModalImage =
      modalPhotos[
        Math.min(Math.max(lastModalIndex, 0), modalPhotos.length - 1)
      ] ?? null;
  });

  function toggleFolderCollapse(folderPath: string) {
    const next = new Set(collapsedFolders);
    if (next.has(folderPath)) next.delete(folderPath);
    else next.add(folderPath);
    collapsedFolders = next;
  }

  function handleImageClickInGroup(photo: PhotoMetadata, folderPath: string) {
    modalGroupPath = folderPath;
    selectedModalImage = photo;
    activeGroupPhotoPath = photo.path;
  }

  async function focusActiveGroupPhoto(path: string) {
    await tick();
    const index = visibleGroupPhotos.findIndex(
      (entry) => entry.photo.path === path,
    );
    if (index < 0) return;
    document
      .querySelector<HTMLElement>(`[data-gallery-index="${index}"]`)
      ?.focus();
  }

  function selectVisibleGroupPhoto(index: number) {
    const entry = visibleGroupPhotos[index];
    if (!entry) return;
    activeGroupPhotoPath = entry.photo.path;
    void focusActiveGroupPhoto(entry.photo.path);
  }

  function moveActiveGroupPhoto(delta: number) {
    if (visibleGroupPhotos.length === 0) {
      activeGroupPhotoPath = null;
      return;
    }
    const current = activeGroupPhotoPath
      ? visibleGroupPhotos.findIndex(
          (entry) => entry.photo.path === activeGroupPhotoPath,
        )
      : -1;
    const next =
      current < 0
        ? 0
        : Math.max(0, Math.min(visibleGroupPhotos.length - 1, current + delta));
    selectVisibleGroupPhoto(next);
  }

  function handlePicksMenuKeydown(event: KeyboardEvent) {
    if (!showPicksMenu) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      showPicksMenu = false;
      picksTriggerBtn?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      picksMenuItemBtn?.focus();
    }
  }

  function handlePicksMenuOutsideClick(event: MouseEvent) {
    if (!showPicksMenu) return;
    const target = event.target;
    if (target instanceof Node && !picksMenuRoot?.contains(target)) {
      showPicksMenu = false;
    }
  }

  function handleAllFoldersKeydown(event: KeyboardEvent) {
    if (isTextEntry(event.target)) return;
    if (get(shortcutHelpOpen)) return;
    if (selectedModalImage || isSlideshowOpen) return;
    if (showExportModal) return;
    if (showMoveRejectsModal) return;
    if (showClearAllConfirmation || showClearFolderConfirmation) return;
    // Current Folder is rendered by the embedded Gallery, which owns
    // its keyboard handling.
    if ($favouriteScope === 'current') return;

    // All Folders has no embedded Gallery, so S starts the picks slideshow
    // here. The scope return above keeps this from duplicating Gallery's S.
    if (
      shortcutMatches(event, 'start-slideshow') &&
      activeFavouritesList.length > 0
    ) {
      event.preventDefault();
      showPicksMenu = false;
      isSlideshowOpen = true;
      return;
    }

    const entries = visibleGroupPhotos;
    if (entries.length === 0) return;
    const activeIndex = activeGroupPhotoPath
      ? entries.findIndex((entry) => entry.photo.path === activeGroupPhotoPath)
      : -1;
    const effectiveIndex = activeIndex >= 0 ? activeIndex : 0;
    const activeEntry = entries[effectiveIndex];
    if (!activeEntry) return;
    const path = activeEntry.photo.path;
    // The photo after the active one, or the one before it at the end of
    // the list: where focus lands once the active photo leaves the list.
    const nextEntry =
      entries[effectiveIndex + 1] ?? entries[effectiveIndex - 1] ?? null;

    if (shortcutMatches(event, 'move-right')) {
      event.preventDefault();
      moveActiveGroupPhoto(1);
    } else if (shortcutMatches(event, 'move-left')) {
      event.preventDefault();
      moveActiveGroupPhoto(-1);
    } else if (shortcutMatches(event, 'home')) {
      event.preventDefault();
      selectVisibleGroupPhoto(0);
    } else if (shortcutMatches(event, 'end')) {
      event.preventDefault();
      selectVisibleGroupPhoto(entries.length - 1);
    } else if (shortcutMatches(event, 'open-viewer')) {
      event.preventDefault();
      modalGroupPath = activeEntry.folderPath;
      selectedModalImage = activeEntry.photo;
      activeGroupPhotoPath = path;
    } else if (shortcutMatches(event, 'unflag')) {
      event.preventDefault();
      void cullFlags.apply(path, 'unflag');
      activeGroupPhotoPath = nextEntry?.photo.path ?? null;
      if (nextEntry) void focusActiveGroupPhoto(nextEntry.photo.path);
    } else if (shortcutMatches(event, 'pick')) {
      event.preventDefault();
      // Picking a picked favourite toggles it off, so it leaves the list
      // just like unflag/reject; land on the next remaining photo.
      const wasPicked = cullFlags.flagOf(path) === 'picked';
      void cullFlags.apply(path, 'pick');
      if (wasPicked) {
        activeGroupPhotoPath = nextEntry?.photo.path ?? null;
        if (nextEntry) void focusActiveGroupPhoto(nextEntry.photo.path);
      }
    } else if (shortcutMatches(event, 'reject')) {
      event.preventDefault();
      void cullFlags.apply(path, 'reject');
      activeGroupPhotoPath = nextEntry?.photo.path ?? null;
      if (nextEntry) void focusActiveGroupPhoto(nextEntry.photo.path);
    }
  }

  function handleVisibleGroupFocusIn(event: FocusEvent) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const card = target.closest<HTMLElement>('[data-gallery-index]');
    if (!card) return;
    const index = Number(card.dataset.galleryIndex);
    const entry = visibleGroupPhotos[index];
    if (entry) activeGroupPhotoPath = entry.photo.path;
  }

  function handleQuickExportFolder(folderPath: string) {
    exportTargetFolder = folderPath;
    showExportModal = true;
  }

  // Rejected files moved on disk: reload picks/cull flags (the backend
  // relocates them) and rescan the open folder so returning to the library
  // grid shows the moved state.
  async function handleMoveRejectsCompleted() {
    await refreshFavourites();
    const folder = get(currentFolder);
    if (folder) await loadPath(folder, true, true);
  }

  // Load once on enter. An $effect here can re-fire if refresh touches tracked state.
  onMount(() => {
    const stopProbe = startProbeSession('favourites');
    probe('favourites.mount', {
      favorites: get(favorites).size,
      scope: get(favouriteScope),
      folder: get(currentFolder),
    });
    void refreshFavourites().then(() => {
      probe('favourites.refreshed', {
        favorites: get(favorites).size,
        photos: get(favouritePhotos).length,
        groups: get(favouriteFolderGroups).length,
        scope: get(favouriteScope),
      });
    });
    return () => {
      probe('favourites.unmount');
      stopProbe();
    };
  });

  $effect(() => {
    setShortcutLayer('favourites', true);
    probe('favourites.shortcutLayer', { active: true });
    return () => {
      setShortcutLayer('favourites', false);
      probe('favourites.shortcutLayer', { active: false });
    };
  });

  // Automatically adjust scope if no folder is open
  $effect(() => {
    if (!$currentFolder && $favouriteScope === 'current') {
      favouriteScope.set('all');
    }
  });

  // Current folder's photos, filtered against the picked set so unflagging
  // in the embedded Gallery removes the photo immediately.
  const currentFolderPhotos = $derived.by(() => {
    if (!$currentFolder) return [];
    return $favouritePhotos.filter(
      (p) =>
        isPathInsideFolder(p.path, $currentFolder!) && $favorites.has(p.path),
    );
  });

  const activeFavouritesList = $derived.by(() =>
    $favouriteScope === 'current'
      ? currentFolderPhotos
      : visibleFolderGroups.flatMap((group) => group.photos),
  );

  const keyboardActions = {
    e: () => {
      exportTargetFolder = null;
      showExportModal = true;
    },
  };

  async function handleClearCurrentFolder() {
    if ($currentFolder) {
      await favorites.clearPrefix($currentFolder);
    }
    showClearFolderConfirmation = false;
  }

  async function handleClearAllFavorites() {
    await favorites.clear();
    showClearAllConfirmation = false;
  }

  async function handleExport({
    mode,
    paths,
    preset,
    fileType,
    clearFlagAfterMove,
  }: ExportRequestOptions) {
    // Captured before the finally block clears the quick-export target.
    const targetFolder = exportTargetFolder;
    stopRequested = false;
    exportResultFreeSpaceBytes = null;
    exportResultFreeSpaceLabel = '';
    try {
      isExporting = true;
      exportStatus = t('picks.preparingExport');
      // Cleared before the folder dialog so Cancel during that dialog is not
      // wiped when the export command starts, and a previous run cannot stick.
      await invoke('begin_export');
      const totalExporting = paths ? paths.length : $favorites.size;
      unlistenExport = await listen('export-progress', (event) => {
        if (stopRequested) return;
        exportStatus = t('picks.exportingProgress', {
          current: String(event.payload),
          total: totalExporting,
        });
      });

      // keep_folder_structure preserves paths relative to root_path when
      // one is given, so only pass a root the selected paths live under:
      // the quick-export target folder, otherwise $currentFolder when
      // every selected path is inside it (or the current-folder scope).
      let rootPath: string | null = null;
      if (targetFolder) {
        rootPath = targetFolder;
      } else if (
        $currentFolder &&
        paths.length > 0 &&
        paths.every((path) => isPathInsideFolder(path, $currentFolder!))
      ) {
        rootPath = $currentFolder;
      } else if ($currentFolder && $favouriteScope === 'current') {
        rootPath = $currentFolder;
      }

      const exported = await exportFavorites(
        mode,
        paths,
        { preset, fileType, clearFlagAfterMove, rootPath },
        () => stopRequested,
      );

      showExportModal = false;
      if (exported) {
        await refreshFavourites();
        exportResultMode = mode;
        exportResultDestination = exported.destination;
        exportResultReport = exported.report;
        exportResultFreeSpaceBytes = exported.freeSpaceBytes ?? null;
        exportResultFreeSpaceLabel = exported.freeSpaceLabel ?? '';
        showExportResult = true;
      }
    } catch (error) {
      logError(`Export failed: ${error}`);
      showExportModal = false;
      const detail = describeExportError(error);
      exportResultMode = mode;
      exportResultDestination = '';
      exportResultFreeSpaceBytes = null;
      exportResultFreeSpaceLabel = '';
      exportResultReport = {
        copied: 0,
        renamed: 0,
        skipped: 0,
        failed: Math.max(paths?.length ?? 0, 1),
        failures: [
          {
            path: '',
            reason: detail,
          },
        ],
        cancelled: false,
        total: Math.max(paths?.length ?? 0, 1),
      };
      showExportResult = true;
    } finally {
      stopExportListener();
      isExporting = false;
      exportStatus = '';
      exportTargetFolder = null;
      stopRequested = false;
    }
  }
</script>

<KeyboardShortcuts actions={keyboardActions} />

<svelte:window
  onkeydown={handleAllFoldersKeydown}
  onkeydowncapture={handlePicksMenuKeydown}
  onclickcapture={handlePicksMenuOutsideClick}
/>

<div class="flex h-full flex-col overflow-hidden bg-background">
  {#if $favorites.size === 0 && !$isLoadingFavourites}
    <div
      class="flex h-full flex-col items-center justify-center p-4 text-center"
    >
      <div
        class="mb-6 flex h-20 w-20 items-center justify-center rounded-2xl bg-primary/10 text-primary"
      >
        <FlagIcon size={40} strokeWidth={1.5} />
      </div>
      <h2 class="text-2xl font-bold tracking-tight text-foreground">
        {t('picks.noPicksYet')}
      </h2>
      <p class="mt-2 max-w-xs leading-relaxed text-muted-foreground">
        {t('picks.noPicksYetBody')}
      </p>
      <Button href="/" variant="outline" class="mt-8"
        >{t('picks.backToLibrary')}</Button
      >
    </div>
  {:else}
    <!-- Slim outcome toolbar -->
    <div
      class="flex min-h-10 shrink-0 flex-nowrap items-center justify-between gap-2 border-b bg-card px-3 py-1.5"
    >
      <div class="flex min-w-0 items-center gap-2">
        {#if $currentFolder}
          <div
            class="flex items-center rounded-md border bg-muted/40 p-0.5"
            role="group"
            aria-label={t('picks.scopeLabel')}
          >
            <button
              type="button"
              class={`flex items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs font-medium transition-colors ${
                $favouriteScope === 'current'
                  ? 'shadow-xs bg-background text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              aria-pressed={$favouriteScope === 'current'}
              onclick={() => {
                favouriteScope.set('current');
                refreshFavourites();
              }}
            >
              <FolderIcon size={14} />
              <span>{t('picks.currentFolder')}</span>
              <span class="tabular-nums text-muted-foreground">
                {$currentFolderFavoritesCount}
              </span>
            </button>

            <button
              type="button"
              class={`flex items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs font-medium transition-colors ${
                $favouriteScope === 'all'
                  ? 'shadow-xs bg-background text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              aria-pressed={$favouriteScope === 'all'}
              onclick={() => {
                favouriteScope.set('all');
                refreshFavourites();
              }}
            >
              <LayersIcon size={14} />
              <span>{t('picks.allFolders')}</span>
              <span class="tabular-nums text-muted-foreground">
                {$favorites.size}
              </span>
            </button>
          </div>
        {:else}
          <span class="truncate text-sm tabular-nums text-foreground">
            {t('picks.pickedAcrossAllFolders', { count: $favorites.size })}
          </span>
        {/if}
      </div>

      <div
        class="min-w-0 flex-1 self-stretch"
        data-tauri-drag-region
        aria-hidden="true"
      ></div>

      <div class="flex shrink-0 items-center gap-1.5">
        {#if $favouriteScope === 'current' && $currentFolder && $currentFolderFavoritesCount > 0}
          <Button
            variant="outline"
            size="sm"
            onclick={() => (showClearFolderConfirmation = true)}
            class="h-7 text-xs"
          >
            {t('picks.clearCurrentSelection')}
          </Button>
        {:else if $favouriteScope === 'all' && $favorites.size > 0}
          <Button
            variant="outline"
            size="sm"
            onclick={() => (showClearAllConfirmation = true)}
            class="h-7 text-xs"
          >
            {t('picks.clearAll')}
          </Button>
        {/if}

        {#if activeFavouritesList.length > 0}
          <div class="relative shrink-0" bind:this={picksMenuRoot}>
            <Button
              variant="outline"
              size="icon"
              bind:ref={picksTriggerBtn}
              class="h-7 w-7"
              aria-label={t('picks.moreActions')}
              aria-haspopup="menu"
              aria-expanded={showPicksMenu}
              onclick={() => (showPicksMenu = !showPicksMenu)}
            >
              <MoreHorizontal size={16} />
            </Button>

            {#if showPicksMenu}
              <div
                role="menu"
                class="absolute right-0 top-full z-30 mt-1.5 min-w-44 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
              >
                <button
                  type="button"
                  role="menuitem"
                  bind:this={picksMenuItemBtn}
                  class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  title={t('picks.startSlideshowOfPicksTitle')}
                  onclick={() => {
                    showPicksMenu = false;
                    isSlideshowOpen = true;
                  }}
                >
                  <Play size={13} class="fill-current text-primary" />
                  {t('picks.slideshow')}
                </button>
              </div>
            {/if}
          </div>
        {/if}

        {#if $currentFolder}
          <Button
            variant="outline"
            size="sm"
            onclick={() => (showMoveRejectsModal = true)}
            class="h-7 gap-1.5 text-xs font-medium"
          >
            <FolderOutputIcon size={14} />
            <span>{t('rejects.title')}</span>
          </Button>
        {/if}

        <Button
          variant="default"
          size="sm"
          onclick={() => {
            exportTargetFolder = null;
            showExportModal = true;
          }}
          class="h-7 gap-1.5 text-xs font-medium"
        >
          <DownloadIcon size={14} />
          <span>{t('picks.exportPicks')}</span>
        </Button>
      </div>
    </div>

    <!-- Main Content Area -->
    <div class="min-h-0 flex-1 overflow-hidden">
      {#if $favouriteScope === 'current' && $currentFolder}
        <!-- View 1: Current Folder Picks -->
        {#if currentFolderPhotos.length === 0}
          <div
            class="flex h-full flex-col items-center justify-center p-6 text-center"
          >
            <div
              class="mb-4 flex h-14 w-14 items-center justify-center rounded-xl bg-muted text-muted-foreground"
            >
              <FolderIcon size={28} />
            </div>
            <h3 class="text-lg font-semibold text-foreground">
              {t('picks.noPicksInThisFolder')}
            </h3>
            <p class="mt-1 max-w-sm text-xs text-muted-foreground">
              {t('picks.noPicksInThisFolderPrefix')}
              <code class="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]"
                >{folderDisplayName($currentFolder)}</code
              >.
            </p>
            <div class="mt-6 flex items-center gap-3">
              <Button href="/" variant="outline" size="sm">
                {t('picks.browseFolder')}
              </Button>
              {#if $favorites.size > 0}
                <Button
                  variant="secondary"
                  size="sm"
                  onclick={() => {
                    favouriteScope.set('all');
                    refreshFavourites();
                  }}
                >
                  {t('picks.viewAllFolders', { count: $favorites.size })}
                </Button>
              {/if}
            </div>
          </div>
        {:else}
          <div class="h-full min-h-0">
            <Gallery
              photos={currentFolderPhotos}
              embedded
              source="favourites"
            />
          </div>
        {/if}
      {:else}
        <!-- Match main: accordion + CSS grid ImageCards. No loading gate. -->
        <div
          class="custom-scrollbar h-full min-h-0 overflow-y-auto p-4 lg:p-6"
          onfocusin={handleVisibleGroupFocusIn}
        >
          <div class="space-y-6">
            {#each visibleFolderGroups as group (group.folder_path)}
              {@const isCollapsed = collapsedFolders.has(group.folder_path)}
              <div class="rounded-lg border bg-card">
                <div
                  class="flex items-center justify-between border-b bg-muted/30 px-4 py-3"
                >
                  <button
                    type="button"
                    class="flex min-w-0 items-center gap-2.5 text-left transition-opacity hover:opacity-80"
                    aria-expanded={!isCollapsed}
                    onclick={() => toggleFolderCollapse(group.folder_path)}
                  >
                    {#if isCollapsed}
                      <ChevronRightIcon
                        size={16}
                        class="shrink-0 text-muted-foreground"
                      />
                    {:else}
                      <ChevronDownIcon
                        size={16}
                        class="shrink-0 text-muted-foreground"
                      />
                    {/if}
                    <FolderIcon size={18} class="shrink-0 text-primary" />
                    <div class="min-w-0">
                      <div class="flex items-center gap-2">
                        <span
                          class="truncate text-sm font-semibold text-foreground"
                        >
                          {group.folder_name}
                        </span>
                        <span
                          class="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold text-primary"
                        >
                          {group.count}
                        </span>
                      </div>
                      <p class="truncate text-[11px] text-muted-foreground">
                        {group.folder_path}
                      </p>
                    </div>
                  </button>
                  <Button
                    variant="ghost"
                    size="sm"
                    class="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground"
                    aria-label={t('picks.exportFolder')}
                    onclick={() => handleQuickExportFolder(group.folder_path)}
                  >
                    <DownloadIcon size={12} />
                    <span class="hidden sm:inline"
                      >{t('picks.exportFolder')}</span
                    >
                  </Button>
                </div>
                {#if !isCollapsed}
                  <div class="p-4">
                    <div
                      class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8"
                    >
                      {#each group.photos as photo (photo.path)}
                        <ImageCard
                          {photo}
                          contextSource="picks"
                          isActive={photo.path ===
                            effectiveActiveGroupPhotoPath}
                          tabindex={photo.path === effectiveActiveGroupPhotoPath
                            ? 0
                            : -1}
                          galleryIndex={visibleGroupIndexByPath.get(
                            photo.path,
                          ) ?? 0}
                          handleImageClick={(p) =>
                            handleImageClickInGroup(p, group.folder_path)}
                        />
                      {/each}
                    </div>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<ImageModal
  bind:selectedImage={selectedModalImage}
  photos={modalPhotos}
  onClose={() => {
    selectedModalImage = null;
    modalGroupPath = null;
  }}
/>

<!-- Slideshow Modal -->
<SlideshowModal
  bind:open={isSlideshowOpen}
  photos={activeFavouritesList}
  onClose={() => (isSlideshowOpen = false)}
/>

<!-- Export Modal -->
<ExportModal
  bind:open={showExportModal}
  folderGroups={visibleFolderGroups}
  currentFolderPath={exportTargetFolder ||
    ($favouriteScope === 'current' ? $currentFolder : null)}
  onExport={handleExport}
  onStop={requestStopExport}
  onCancel={() => {
    showExportModal = false;
    exportTargetFolder = null;
  }}
  {isExporting}
  {exportStatus}
/>

<MoveRejectsModal
  bind:open={showMoveRejectsModal}
  folderRoot={$currentFolder ?? ''}
  onCompleted={handleMoveRejectsCompleted}
  onClose={() => (showMoveRejectsModal = false)}
/>

<ExportResultModal
  bind:open={showExportResult}
  report={exportResultReport}
  destination={exportResultDestination}
  mode={exportResultMode}
  freeSpaceBytes={exportResultFreeSpaceBytes}
  freeSpaceLabel={exportResultFreeSpaceLabel}
  onClose={() => {
    showExportResult = false;
  }}
/>

<!-- Confirmation for Clear Current Folder -->
<ConfirmationModal
  bind:open={showClearFolderConfirmation}
  title={t('picks.clearCurrentFolderTitle')}
  description={t('picks.clearCurrentFolderDescription', {
    count: tp(
      $currentFolderFavoritesCount,
      'picksCount.one',
      'picksCount.other',
    ),
    folder: $currentFolder
      ? folderDisplayName($currentFolder)
      : t('picks.thisFolder'),
  })}
  confirmText={t('picks.clearFolder')}
  cancelText={t('common.cancel')}
  variant="destructive"
  icon={TrashIcon}
  onConfirm={handleClearCurrentFolder}
  onCancel={() => (showClearFolderConfirmation = false)}
/>

<!-- Confirmation for Clear All -->
<ConfirmationModal
  bind:open={showClearAllConfirmation}
  title={t('picks.clearAllTitle')}
  description={t('picks.clearAllDescription')}
  confirmText={t('picks.clearAll')}
  cancelText={t('common.cancel')}
  variant="destructive"
  icon={TrashIcon}
  onConfirm={handleClearAllFavorites}
  onCancel={() => (showClearAllConfirmation = false)}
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

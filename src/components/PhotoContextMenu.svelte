<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { tick, untrack } from 'svelte';
  import { errorText } from '$lib/errorText';
  import { t, type MessageKey } from '$lib/i18n';
  import {
    buildShareMenuIds,
    clampMenuPosition,
    clampSubmenuTop,
    computeSubmenuSide,
    isPhotoUnreadable,
    photoFileName,
    revealLabelKey,
    type PhotoContextActionId,
  } from '$lib/photoContextMenu';
  import {
    closePhotoContextMenu,
    photoContextMenu,
    platformCapabilities,
  } from '../stores/contextMenuStore';
  import { toasts } from '../stores/toastStore';
  import type { ExportReport, PhotoMetadata } from '../types/photo';
  import {
    describeExportError,
    exportFavorites,
  } from './common/ImageOperations';
  import ExportResultModal from './modals/ExportResultModal.svelte';

  const itemClass =
    'flex w-full items-center gap-2 whitespace-nowrap rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] disabled:cursor-not-allowed disabled:opacity-40';

  let menuEl = $state<HTMLDivElement | null>(null);
  let submenuEl = $state<HTMLDivElement | null>(null);
  let shareTriggerEl = $state<HTMLButtonElement | null>(null);
  let shareOpen = $state(false);
  let submenuSide = $state<'right' | 'left'>('right');
  let submenuTop = $state(0);
  let menuPos = $state({ left: 0, top: 0 });

  let exporting = $state(false);
  let exportResultOpen = $state(false);
  let exportResultReport = $state<ExportReport | null>(null);
  let exportResultDestination = $state('');
  let exportResultFreeSpaceBytes = $state<number | null>(null);
  let exportResultFreeSpaceLabel = $state('');

  const unreadable = $derived(
    $photoContextMenu.photo
      ? isPhotoUnreadable($photoContextMenu.photo)
      : false,
  );
  const revealKey = $derived(revealLabelKey($platformCapabilities.os));
  const shareIds = $derived(
    buildShareMenuIds($platformCapabilities.supports_system_share),
  );

  function shareLabel(id: PhotoContextActionId): MessageKey {
    switch (id) {
      case 'copy-image':
        return 'contextMenu.copyImage';
      case 'copy-file':
        return 'contextMenu.copyFile';
      case 'copy-path':
        return 'contextMenu.copyPath';
      case 'copy-filename':
        return 'contextMenu.copyFilename';
      case 'system-share':
        return 'contextMenu.systemShare';
      case 'export-photo':
        return 'contextMenu.exportPhoto';
      case 'reveal':
        return revealKey;
      case 'wallpaper':
        return 'contextMenu.wallpaper';
    }
  }

  function isEnabledElement(el: HTMLElement): boolean {
    if (el instanceof HTMLButtonElement && el.disabled) return false;
    return el.getAttribute('aria-disabled') !== 'true';
  }

  function mainMenuItems(): HTMLElement[] {
    if (!menuEl) return [];
    return Array.from(
      menuEl.querySelectorAll<HTMLElement>(
        ':scope > button, :scope > div.relative > button',
      ),
    ).filter(
      (el) => el.closest('[role="menu"]') === menuEl && isEnabledElement(el),
    );
  }

  function submenuItems(): HTMLElement[] {
    if (!submenuEl) return [];
    return Array.from(
      submenuEl.querySelectorAll<HTMLElement>('[data-action]'),
    ).filter(isEnabledElement);
  }

  function openShare(): void {
    if (shareOpen) return;
    submenuTop = 0;
    shareOpen = true;
  }

  async function openShareAndFocusFirst(): Promise<void> {
    openShare();
    await tick();
    submenuItems()[0]?.focus({ preventScroll: true });
  }

  async function runExportPhoto(photo: PhotoMetadata): Promise<void> {
    if (exporting) return;
    exporting = true;
    closePhotoContextMenu(false);
    try {
      await invoke('begin_export');
      const exported = await exportFavorites('copy', [photo.path], {
        preset: 'flat_folder',
        fileType: 'raw_and_jpeg',
        clearFlagAfterMove: false,
        rootPath: null,
      });
      if (exported) {
        exportResultDestination = exported.destination;
        exportResultReport = exported.report;
        exportResultFreeSpaceBytes = exported.freeSpaceBytes ?? null;
        exportResultFreeSpaceLabel = exported.freeSpaceLabel ?? '';
        exportResultOpen = true;
      }
    } catch (error) {
      exportResultDestination = '';
      exportResultFreeSpaceBytes = null;
      exportResultFreeSpaceLabel = '';
      exportResultReport = {
        copied: 0,
        renamed: 0,
        skipped: 0,
        failed: 1,
        failures: [{ path: '', reason: describeExportError(error) }],
        cancelled: false,
        total: 1,
      };
      exportResultOpen = true;
    } finally {
      exporting = false;
    }
  }

  async function runAction(id: PhotoContextActionId): Promise<void> {
    const photo = $photoContextMenu.photo;
    if (!photo) return;
    if (id === 'export-photo') {
      if (exporting) return;
      await runExportPhoto(photo);
      return;
    }
    const path = photo.path;
    const fileName = photoFileName(photo);
    closePhotoContextMenu(false);
    try {
      switch (id) {
        case 'reveal':
          await invoke('reveal_in_file_manager', { path });
          toasts.show(t('contextMenu.revealSuccess'), undefined, 'info');
          break;
        case 'wallpaper': {
          const result = await invoke<'applied' | 'cancelled'>(
            'set_as_wallpaper',
            { path },
          );
          if (result === 'applied') {
            toasts.show(t('contextMenu.wallpaperSuccess'), undefined, 'info');
          }
          break;
        }
        case 'copy-image':
          await invoke('copy_image_to_clipboard', { path });
          toasts.show(t('contextMenu.copiedImage'), undefined, 'info');
          break;
        case 'copy-file':
          await invoke('copy_file_to_clipboard', { path });
          toasts.show(t('contextMenu.copiedFile'), undefined, 'info');
          break;
        case 'copy-path':
          await navigator.clipboard.writeText(path);
          toasts.show(t('contextMenu.copiedPath'), undefined, 'info');
          break;
        case 'copy-filename':
          await navigator.clipboard.writeText(fileName);
          toasts.show(t('contextMenu.copiedFilename'), undefined, 'info');
          break;
        case 'system-share': {
          const result = await invoke<'shared' | 'cancelled'>(
            'system_share_photo',
            { path },
          );
          if (result === 'shared') {
            toasts.show(t('contextMenu.systemShareSuccess'), undefined, 'info');
          }
          break;
        }
      }
    } catch (error) {
      const prefix =
        id === 'copy-image' ||
        id === 'copy-file' ||
        id === 'copy-path' ||
        id === 'copy-filename'
          ? t('contextMenu.copyFailed')
          : t('contextMenu.actionFailed');
      toasts.show(`${prefix} ${errorText(error)}`);
    }
  }

  function handleItemClick(action: string): void {
    if (action === 'share') {
      openShare();
      return;
    }
    void runAction(action as PhotoContextActionId);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!$photoContextMenu.open) return;
    const key = event.key;

    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (shareOpen) {
        shareOpen = false;
        shareTriggerEl?.focus({ preventScroll: true });
      } else {
        closePhotoContextMenu(true);
      }
      return;
    }

    const activeEl =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const inSubmenu = Boolean(
      submenuEl && activeEl && submenuEl.contains(activeEl),
    );
    const onShareTrigger =
      activeEl === shareTriggerEl ||
      activeEl?.getAttribute('data-action') === 'share';

    if (
      key === 'ArrowDown' ||
      key === 'ArrowUp' ||
      key === 'Home' ||
      key === 'End'
    ) {
      event.preventDefault();
      event.stopPropagation();
      const items = inSubmenu ? submenuItems() : mainMenuItems();
      if (items.length === 0) return;
      const index = activeEl ? items.indexOf(activeEl) : -1;
      let nextIndex: number;
      if (key === 'Home') {
        nextIndex = 0;
      } else if (key === 'End') {
        nextIndex = items.length - 1;
      } else if (key === 'ArrowDown') {
        nextIndex = index < 0 ? 0 : (index + 1) % items.length;
      } else {
        nextIndex =
          index < 0
            ? items.length - 1
            : (index - 1 + items.length) % items.length;
      }
      items[nextIndex]?.focus({ preventScroll: true });
      return;
    }

    if (key === 'ArrowRight') {
      if (onShareTrigger) {
        event.preventDefault();
        event.stopPropagation();
        void openShareAndFocusFirst();
      }
      return;
    }

    if (key === 'ArrowLeft') {
      if (inSubmenu) {
        event.preventDefault();
        event.stopPropagation();
        shareOpen = false;
        shareTriggerEl?.focus({ preventScroll: true });
      } else if (activeEl && menuEl?.contains(activeEl)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }

    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      // Only the Share trigger is intercepted: Enter/Space opens the submenu
      // and focuses its first item. Leaf items are left alone so the native
      // button fires `onclick` exactly once.
      if (onShareTrigger && activeEl && menuEl?.contains(activeEl)) {
        event.preventDefault();
        event.stopPropagation();
        void openShareAndFocusFirst();
      }
      return;
    }

    // Swallow other keys pressed while focus is in the menu so the grid or
    // viewer underneath cannot act on them. Tab is left alone so focus can
    // always leave the menu.
    if (key !== 'Tab' && activeEl && menuEl?.contains(activeEl)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  // Clamp to the viewport after measuring the rendered menu, focus the first
  // item, and dismiss on outside pointer / blur / resize / scroll.
  $effect(() => {
    const open = $photoContextMenu.open;
    const photo = $photoContextMenu.photo;
    const x = $photoContextMenu.x;
    const y = $photoContextMenu.y;
    if (!open || !photo) return;

    shareOpen = false;
    submenuTop = 0;
    menuPos = { left: x, top: y };

    let cancelled = false;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (menuEl && target instanceof Node && !menuEl.contains(target)) {
        closePhotoContextMenu(false);
      }
    };
    const onBlur = () => closePhotoContextMenu(false);
    const onResize = () => closePhotoContextMenu(false);
    const onScroll = () => closePhotoContextMenu(false);

    window.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);

    void tick().then(() => {
      if (cancelled) return;
      untrack(() => {
        if (!menuEl) return;
        const rect = menuEl.getBoundingClientRect();
        menuPos = clampMenuPosition(
          x,
          y,
          rect.width,
          rect.height,
          window.innerWidth,
          window.innerHeight,
        );
        mainMenuItems()[0]?.focus({ preventScroll: true });
      });
    });

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', handleKeydown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  });

  // Flip the submenu to the left when it would overflow horizontally, and
  // shift it up when it would overflow the bottom of the viewport.
  $effect(() => {
    if (!shareOpen) return;
    let cancelled = false;
    void tick().then(() => {
      if (cancelled) return;
      untrack(() => {
        if (!menuEl || !submenuEl) return;
        const menuRect = menuEl.getBoundingClientRect();
        const submenuRect = submenuEl.getBoundingClientRect();
        submenuSide = computeSubmenuSide(
          menuRect.right,
          submenuRect.width,
          window.innerWidth,
        );
        const triggerRect = shareTriggerEl?.getBoundingClientRect();
        if (triggerRect) {
          const desiredTop = clampSubmenuTop(
            triggerRect.top,
            submenuRect.height,
            window.innerHeight,
          );
          submenuTop += desiredTop - submenuRect.top;
        }
      });
    });
    return () => {
      cancelled = true;
    };
  });
</script>

{#if $photoContextMenu.open && $photoContextMenu.photo}
  <div
    bind:this={menuEl}
    role="menu"
    tabindex="-1"
    aria-label={t('contextMenu.label')}
    class="fixed z-[70] min-w-52 rounded-md border border-border bg-popover p-1 text-xs text-popover-foreground shadow-md"
    style="left: {menuPos.left}px; top: {menuPos.top}px;"
    oncontextmenu={(event) => event.preventDefault()}
  >
    <button
      type="button"
      role="menuitem"
      data-action="reveal"
      class={itemClass}
      onmouseenter={() => (shareOpen = false)}
      onclick={() => handleItemClick('reveal')}
    >
      <span class="flex-1">{t(revealKey)}</span>
    </button>

    <button
      type="button"
      role="menuitem"
      data-action="wallpaper"
      class={itemClass}
      disabled={unreadable}
      aria-disabled={unreadable ? 'true' : undefined}
      tabindex={unreadable ? -1 : 0}
      onmouseenter={() => (shareOpen = false)}
      onclick={() => handleItemClick('wallpaper')}
    >
      <span class="flex-1">{t('contextMenu.wallpaper')}</span>
    </button>

    <div class="my-1 h-px bg-border" role="separator"></div>

    <div class="relative">
      <button
        type="button"
        role="menuitem"
        bind:this={shareTriggerEl}
        data-action="share"
        class={itemClass}
        aria-haspopup="menu"
        aria-expanded={shareOpen}
        onmouseenter={() => openShare()}
        onclick={() => handleItemClick('share')}
      >
        <span class="flex-1">{t('contextMenu.share')}</span>
        <ChevronRight size={13} aria-hidden="true" class="shrink-0" />
      </button>

      {#if shareOpen}
        <div
          bind:this={submenuEl}
          role="menu"
          tabindex="-1"
          aria-label={t('contextMenu.share')}
          style="top: {submenuTop}px;"
          class={`absolute z-[70] min-w-52 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md ${
            submenuSide === 'right' ? 'left-full' : 'right-full'
          }`}
        >
          {#each shareIds as id (id)}
            {#if id === 'export-photo'}
              <div class="my-1 h-px bg-border" role="separator"></div>
            {/if}
            <button
              type="button"
              role="menuitem"
              data-action={id}
              class={itemClass}
              disabled={id === 'copy-image' && unreadable}
              aria-disabled={id === 'copy-image' && unreadable
                ? 'true'
                : undefined}
              tabindex={id === 'copy-image' && unreadable ? -1 : 0}
              onclick={() => handleItemClick(id)}
            >
              <span class="flex-1">{t(shareLabel(id))}</span>
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}

<ExportResultModal
  bind:open={exportResultOpen}
  report={exportResultReport}
  destination={exportResultDestination}
  mode="copy"
  freeSpaceBytes={exportResultFreeSpaceBytes}
  freeSpaceLabel={exportResultFreeSpaceLabel}
  onClose={() => {
    exportResultOpen = false;
  }}
/>

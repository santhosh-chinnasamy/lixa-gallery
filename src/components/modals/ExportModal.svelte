<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { Switch } from '$lib/components/ui/switch';
  import { Label } from '$lib/components/ui/label';
  import { open as openDirectoryPicker } from '@tauri-apps/plugin-dialog';
  import Download from '@lucide/svelte/icons/download';
  import FolderOutput from '@lucide/svelte/icons/folder-output';
  import Copy from '@lucide/svelte/icons/copy';
  import Folder from '@lucide/svelte/icons/folder';
  import Check from '@lucide/svelte/icons/check';
  import Layers from '@lucide/svelte/icons/layers';
  import type {
    ExportFileType,
    ExportPreset,
    FavouriteFolderGroup,
  } from '../../types/photo';
  import {
    fetchDiskFreeSpace,
    normalizeDiskSpaceLabel,
    pickFreeSpaceProbePath,
    type DiskSpaceInfo,
    type ExportRequestOptions,
  } from '$lib/exportOptions';
  import { t, tp, type MessageKey } from '$lib/i18n';

  let {
    open = $bindable(false),
    folderGroups = [],
    currentFolderPath = null,
    onExport,
    onCancel,
    onStop,
    isExporting = false,
    exportStatus = '',
  }: {
    open: boolean;
    folderGroups?: FavouriteFolderGroup[];
    currentFolderPath?: string | null;
    onExport: (options: ExportRequestOptions) => void;
    onCancel: () => void;
    onStop: () => void;
    isExporting?: boolean;
    exportStatus?: string;
  } = $props();

  let exportScope = $state<'current' | 'all' | 'custom'>('all');
  let preset = $state<ExportPreset>('keep_folder_structure');
  let fileType = $state<ExportFileType>('raw_and_jpeg');
  let clearFlagAfterMove = $state(false);
  let confirmingMove = $state(false);
  let selectedFolderPaths = $state<Set<string>>(new Set());
  let customDestinationPath = $state<string | null>(null);
  let freeSpaceInfo = $state<DiskSpaceInfo | null>(null);
  let freeSpaceLoading = $state(false);
  let freeSpaceRequestId = 0;

  const presetOptions: { value: ExportPreset; label: MessageKey }[] = [
    {
      value: 'keep_folder_structure',
      label: 'export.presetKeepFolderStructure',
    },
    { value: 'flat_folder', label: 'export.presetFlatFolder' },
    { value: 'subfolder_by_status', label: 'export.presetSubfolderByStatus' },
  ];

  const fileTypeOptions: { value: ExportFileType; label: MessageKey }[] = [
    { value: 'raw_and_jpeg', label: 'export.fileTypeRawAndJpeg' },
    { value: 'jpeg_only', label: 'export.fileTypeJpegOnly' },
    { value: 'raw_only', label: 'export.fileTypeRawOnly' },
    { value: 'heic_only', label: 'export.fileTypeHeicOnly' },
  ];

  // Initialize or adjust scope when opening; reset the move
  // confirmation whenever the modal opens or closes.
  let previousOpen = open;
  $effect(() => {
    if (open !== previousOpen) {
      previousOpen = open;
      confirmingMove = false;
      customDestinationPath = null;
    }
    if (open) {
      if (
        currentFolderPath &&
        folderGroups.some((g) => g.folder_path === currentFolderPath)
      ) {
        exportScope = 'current';
      } else {
        exportScope = 'all';
      }
      selectedFolderPaths = new Set(folderGroups.map((g) => g.folder_path));
    }
  });

  const currentGroup = $derived(
    currentFolderPath
      ? folderGroups.find((g) => g.folder_path === currentFolderPath)
      : null,
  );

  const totalPhotoCount = $derived(
    folderGroups.reduce((acc, g) => acc + g.count, 0),
  );

  const selectedPhotos = $derived.by(() => {
    if (exportScope === 'current' && currentGroup) {
      return currentGroup.photos.map((p) => p.path);
    }
    if (exportScope === 'all') {
      return folderGroups.flatMap((g) => g.photos.map((p) => p.path));
    }
    return folderGroups
      .filter((g) => selectedFolderPaths.has(g.folder_path))
      .flatMap((g) => g.photos.map((p) => p.path));
  });

  const probePath = $derived(
    pickFreeSpaceProbePath(
      currentFolderPath,
      folderGroups,
      customDestinationPath,
    ),
  );

  const freeSpaceLabel = $derived(normalizeDiskSpaceLabel(freeSpaceInfo));

  const freeSpaceHint = $derived.by(() => {
    const queried = freeSpaceInfo?.queried_path?.trim();
    if (queried) return queried;
    return probePath ?? '';
  });

  // Probe free space when the modal opens and whenever the probe path
  // changes. The request id drops stale responses so a slow earlier check
  // never overwrites a newer one.
  $effect(() => {
    const path = probePath;
    if (!open || !path) {
      freeSpaceRequestId += 1;
      freeSpaceInfo = null;
      freeSpaceLoading = false;
      return;
    }
    const requestId = ++freeSpaceRequestId;
    freeSpaceLoading = true;
    freeSpaceInfo = null;
    void fetchDiskFreeSpace(path).then((info) => {
      if (requestId !== freeSpaceRequestId) return;
      freeSpaceInfo = info;
      freeSpaceLoading = false;
    });
  });

  function toggleFolder(path: string) {
    const next = new Set(selectedFolderPaths);
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
    }
    selectedFolderPaths = next;
  }

  // Probe-only: the export destination is still chosen on Copy/Move.
  async function handleCheckDestination() {
    try {
      const selected = await openDirectoryPicker({ directory: true });
      const picked = Array.isArray(selected) ? selected[0] : selected;
      if (typeof picked === 'string' && picked.trim()) {
        customDestinationPath = picked.trim();
      }
    } catch {
      // Ignore picker failures: checking space never blocks exporting.
    }
  }

  function handleCopyClick() {
    onExport({
      mode: 'copy',
      paths: selectedPhotos,
      preset,
      fileType,
      clearFlagAfterMove,
    });
  }

  function handleConfirmMove() {
    onExport({
      mode: 'move',
      paths: selectedPhotos,
      preset,
      fileType,
      clearFlagAfterMove,
    });
  }
</script>

<Dialog
  bind:open
  onOpenChange={(next) => {
    if (next) return;
    if (isExporting) {
      onStop();
      open = true;
      return;
    }
    onCancel();
  }}
>
  <DialogContent class="bg-background sm:max-w-[500px]">
    <DialogHeader>
      <DialogTitle class="flex items-center gap-2">
        <Download class="h-5 w-5 text-primary" />
        {t('export.title')}
      </DialogTitle>
    </DialogHeader>

    {#if isExporting}
      <div class="flex flex-col items-center justify-center space-y-4 py-8">
        <div
          class="h-8 w-8 animate-spin rounded-full border-b-2 border-primary"
        ></div>
        <p class="text-sm font-medium text-muted-foreground">{exportStatus}</p>
      </div>
    {:else}
      <div class="min-w-0 space-y-4 py-2">
        <!-- Scope Selection -->
        <div class="space-y-2">
          <Label
            class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
          >
            {t('export.sourceLabel')}
          </Label>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {#if currentGroup}
              <button
                type="button"
                class={`flex flex-col items-start rounded-lg border p-2.5 text-left text-xs transition-all ${
                  exportScope === 'current'
                    ? 'border-primary bg-primary/10 font-medium text-primary ring-1 ring-primary'
                    : 'bg-card text-muted-foreground hover:bg-accent'
                }`}
                onclick={() => (exportScope = 'current')}
                aria-pressed={exportScope === 'current'}
              >
                <span class="truncate font-semibold text-foreground"
                  >{t('export.scopeCurrent')}</span
                >
                <span class="mt-1 text-[11px] opacity-80">
                  {tp(currentGroup.count, 'photo.one', 'photo.other')}
                </span>
              </button>
            {/if}

            <button
              type="button"
              class={`flex flex-col items-start rounded-lg border p-2.5 text-left text-xs transition-all ${
                exportScope === 'all'
                  ? 'border-primary bg-primary/10 font-medium text-primary ring-1 ring-primary'
                  : 'bg-card text-muted-foreground hover:bg-accent'
              } ${!currentGroup ? 'sm:col-span-2' : ''}`}
              onclick={() => (exportScope = 'all')}
              aria-pressed={exportScope === 'all'}
            >
              <span class="font-semibold text-foreground"
                >{t('export.scopeAll')}</span
              >
              <span class="mt-1 text-[11px] opacity-80">
                {t('export.allFoldersSummary', {
                  photos: tp(totalPhotoCount, 'photo.one', 'photo.other'),
                  folders: tp(
                    folderGroups.length,
                    'folder.one',
                    'folder.other',
                  ),
                })}
              </span>
            </button>

            <button
              type="button"
              class={`flex flex-col items-start rounded-lg border p-2.5 text-left text-xs transition-all ${
                exportScope === 'custom'
                  ? 'border-primary bg-primary/10 font-medium text-primary ring-1 ring-primary'
                  : 'bg-card text-muted-foreground hover:bg-accent'
              }`}
              onclick={() => (exportScope = 'custom')}
              aria-pressed={exportScope === 'custom'}
            >
              <span class="font-semibold text-foreground"
                >{t('export.scopeSelectFolders')}</span
              >
              <span class="mt-1 text-[11px] opacity-80">
                {t('export.selectedSummary', {
                  selected: selectedFolderPaths.size,
                  total: folderGroups.length,
                })}
              </span>
            </button>
          </div>
        </div>

        <!-- Custom Folder Checklist (when custom scope is active) -->
        {#if exportScope === 'custom'}
          <div
            class="max-h-40 space-y-1 overflow-y-auto rounded-lg border bg-muted/20 p-2"
          >
            {#each folderGroups as group (group.folder_path)}
              {@const isSelected = selectedFolderPaths.has(group.folder_path)}
              <button
                type="button"
                class="flex min-h-9 w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted"
                aria-pressed={isSelected}
                onclick={() => toggleFolder(group.folder_path)}
              >
                <div class="flex min-w-0 items-center gap-2">
                  <div
                    class={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      isSelected
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-muted-foreground/40 bg-background'
                    }`}
                  >
                    {#if isSelected}
                      <Check size={12} strokeWidth={3} />
                    {/if}
                  </div>
                  <span class="truncate font-medium text-foreground">
                    {group.folder_name}
                  </span>
                </div>
                <span
                  class="ml-2 shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                >
                  {group.count}
                </span>
              </button>
            {/each}
          </div>
        {/if}

        <!-- Output Settings -->
        <div
          class="min-w-0 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
        >
          <div class="space-y-1.5">
            <Label
              class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('export.preset')}
            </Label>
            <div
              class="grid grid-cols-3 gap-2"
              role="radiogroup"
              aria-label={t('export.preset')}
            >
              {#each presetOptions as option (option.value)}
                <button
                  type="button"
                  role="radio"
                  aria-checked={preset === option.value}
                  class={`flex min-h-9 items-center justify-center rounded-lg border px-2 py-2 text-center text-xs leading-tight transition-all ${
                    preset === option.value
                      ? 'border-primary bg-primary/10 font-medium text-primary ring-1 ring-primary'
                      : 'border-border bg-card text-muted-foreground hover:bg-accent'
                  }`}
                  onclick={() => (preset = option.value)}
                >
                  {t(option.label)}
                </button>
              {/each}
            </div>
          </div>

          <div class="space-y-1.5">
            <Label
              class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('export.fileType')}
            </Label>
            <div
              class="grid grid-cols-2 gap-2 sm:grid-cols-4"
              role="radiogroup"
              aria-label={t('export.fileType')}
            >
              {#each fileTypeOptions as option (option.value)}
                <button
                  type="button"
                  role="radio"
                  aria-checked={fileType === option.value}
                  class={`flex min-h-9 items-center justify-center rounded-lg border px-2 py-2 text-center text-xs leading-tight transition-all ${
                    fileType === option.value
                      ? 'border-primary bg-primary/10 font-medium text-primary ring-1 ring-primary'
                      : 'border-border bg-card text-muted-foreground hover:bg-accent'
                  }`}
                  onclick={() => (fileType = option.value)}
                >
                  {t(option.label)}
                </button>
              {/each}
            </div>
          </div>

          <div
            class="flex items-center justify-between gap-3 border-t border-border pt-3"
          >
            <div class="space-y-0.5">
              <Label class="text-xs font-medium text-foreground">
                {t('export.clearFlagAfterMove')}
              </Label>
              <p class="text-[11px] text-muted-foreground">
                {t('export.clearFlagAfterMoveHelp')}
              </p>
            </div>
            <Switch
              checked={clearFlagAfterMove}
              aria-label={t('export.clearFlagAfterMove')}
              onCheckedChange={(v) => (clearFlagAfterMove = v)}
            />
          </div>

          <div
            class="flex items-center justify-between gap-2 border-t border-border pt-3"
          >
            <div class="min-w-0 flex-1">
              {#if freeSpaceLoading}
                <p
                  class="truncate text-xs tabular-nums text-muted-foreground"
                  role="status"
                >
                  {t('export.freeSpaceChecking')}
                </p>
              {:else if freeSpaceLabel}
                <p
                  class="truncate text-xs tabular-nums text-foreground"
                  role="status"
                  title={freeSpaceHint || undefined}
                >
                  <span class="font-medium">
                    {t('export.freeSpace', { label: freeSpaceLabel })}
                  </span>
                  {#if freeSpaceHint}
                    <span class="text-muted-foreground">
                      · {freeSpaceHint}
                    </span>
                  {/if}
                </p>
              {/if}
            </div>
            <Button
              variant="ghost"
              size="sm"
              class="min-h-9 shrink-0 text-xs"
              onclick={handleCheckDestination}
            >
              <Folder class="h-4 w-4" />
              {t('export.checkDestination')}
            </Button>
          </div>
        </div>

        <!-- Summary & Action Buttons -->
        <div class="pt-2 text-xs font-medium text-foreground">
          {t('export.readyToExport')}
          <span
            class="rounded bg-primary/10 px-1.5 py-0.5 font-bold text-primary"
            >{selectedPhotos.length}</span
          >
          {tp(
            selectedPhotos.length,
            'export.photoSuffix.one',
            'export.photoSuffix.other',
          )}:
        </div>

        {#if confirmingMove}
          <div
            class="space-y-3 rounded-lg border border-border bg-destructive/5 p-3"
            role="alertdialog"
            aria-label={t('export.moveConfirmTitle')}
          >
            <div class="space-y-1">
              <p class="text-xs font-semibold text-foreground">
                {t('export.moveConfirmTitle')}
              </p>
              <p class="text-xs leading-relaxed text-muted-foreground">
                {t('export.moveConfirmBody')}
              </p>
            </div>
            <div class="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                class="min-h-9"
                onclick={() => (confirmingMove = false)}
              >
                {t('export.cancel')}
              </Button>
              <Button
                variant="destructive"
                class="min-h-9"
                disabled={selectedPhotos.length === 0}
                onclick={handleConfirmMove}
              >
                {t('export.moveConfirmAction')}
              </Button>
            </div>
          </div>
        {:else}
          <div class="grid gap-2.5">
            <Button
              class="h-auto w-full flex-col items-start gap-1 p-3 text-left"
              disabled={selectedPhotos.length === 0}
              onclick={handleCopyClick}
            >
              <div class="flex items-center gap-2 font-semibold">
                <Copy class="h-4 w-4 text-primary-foreground" />
                {t('export.copyToFolder')}
              </div>
              <p class="text-xs font-normal text-primary-foreground/80">
                {t('export.copyToFolderHelp')}
              </p>
            </Button>

            <Button
              variant="outline"
              class="h-auto w-full flex-col items-start gap-1 p-3 text-left hover:bg-muted/50"
              disabled={selectedPhotos.length === 0}
              onclick={() => (confirmingMove = true)}
            >
              <div class="flex items-center gap-2 font-semibold">
                <FolderOutput class="h-4 w-4 text-muted-foreground" />
                {t('export.moveToFolder')}
              </div>
              <p class="text-xs font-normal text-muted-foreground">
                {t('export.moveToFolderHelp')}
              </p>
            </Button>
          </div>
        {/if}
      </div>
    {/if}

    <DialogFooter>
      <Button
        variant="ghost"
        onclick={() => (isExporting ? onStop() : onCancel())}
      >
        {isExporting ? t('export.stopAfterCurrentFile') : t('export.cancel')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

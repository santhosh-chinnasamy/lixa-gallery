<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { Label } from '$lib/components/ui/label';
  import { openPath } from '@tauri-apps/plugin-opener';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import FolderOutput from '@lucide/svelte/icons/folder-output';
  import type {
    MoveRejectsEstimate,
    MoveRejectsReport,
    RejectDestination,
  } from '../../types/photo';
  import { errorText } from '$lib/errorText';
  import {
    estimateMoveRejects,
    executeMoveRejects,
    formatBytesCompact,
    moveRejectsByFolderEntries,
    summarizeMoveRejectsReport,
  } from '$lib/moveRejects';
  import { t } from '$lib/i18n';

  let {
    open = $bindable(false),
    folderRoot = '',
    onCompleted,
    onClose,
  }: {
    open: boolean;
    folderRoot?: string;
    onCompleted?: (report: MoveRejectsReport) => void;
    onClose?: () => void;
  } = $props();

  let destination = $state<RejectDestination>('rejected_subfolder');
  let estimate = $state<MoveRejectsEstimate | null>(null);
  let estimateLoading = $state(false);
  let estimateError = $state('');
  let isRunning = $state(false);
  let runError = $state('');
  let runErrorDetail = $state('');
  let report = $state<MoveRejectsReport | null>(null);
  let openError = $state('');
  let cancelButton = $state<HTMLButtonElement | null>(null);

  let estimateRequestId = 0;

  const isEmpty = $derived(estimate !== null && estimate.reject_count === 0);
  const canConfirm = $derived(
    !isRunning &&
      !estimateLoading &&
      !estimateError &&
      !!folderRoot &&
      estimate !== null &&
      estimate.reject_count > 0,
  );
  const summary = $derived(summarizeMoveRejectsReport(report));
  const folderEntries = $derived(moveRejectsByFolderEntries(report));
  const hasFailures = $derived((report?.failed ?? 0) > 0);

  const resultSummaryText = $derived.by(() => {
    if (!report || !summary) return '';
    if (hasFailures) {
      return summary.placed === 0 && report.skipped === 0
        ? t('rejects.summaryFailedAll')
        : t('rejects.summaryPartial');
    }
    return t('rejects.summaryComplete');
  });

  async function loadEstimate() {
    const root = folderRoot;
    if (!root) {
      estimate = null;
      estimateLoading = false;
      estimateError = '';
      return;
    }
    const requestId = ++estimateRequestId;
    estimateLoading = true;
    estimateError = '';
    try {
      const result = await estimateMoveRejects(root, destination);
      if (requestId !== estimateRequestId) return;
      estimate = result;
    } catch (error) {
      if (requestId !== estimateRequestId) return;
      estimate = null;
      estimateError = errorText(error);
    } finally {
      if (requestId === estimateRequestId) estimateLoading = false;
    }
  }

  // Fresh dry-run estimate each time the modal opens.
  let previousOpen = open;
  $effect(() => {
    if (open === previousOpen) return;
    previousOpen = open;
    if (open) {
      destination = 'rejected_subfolder';
      estimate = null;
      estimateError = '';
      runError = '';
      runErrorDetail = '';
      report = null;
      openError = '';
      void loadEstimate();
    } else {
      estimateRequestId += 1;
      estimateLoading = false;
      isRunning = false;
    }
  });

  // Cancel is the default focus when the dialog opens (bits-ui does not
  // honor a bare autofocus attribute for its initial focus target).
  $effect(() => {
    if (open && !report && !isRunning) {
      cancelButton?.focus({ preventScroll: true });
    }
  });

  function selectDestination(next: RejectDestination) {
    if (isRunning || next === destination) return;
    destination = next;
    void loadEstimate();
  }

  async function handleConfirm() {
    if (!canConfirm) return;
    isRunning = true;
    runError = '';
    runErrorDetail = '';
    try {
      const result = await executeMoveRejects(folderRoot, destination);
      report = result;
      onCompleted?.(result);
    } catch (error) {
      runError = t('rejects.runFailed');
      runErrorDetail = errorText(error);
    } finally {
      isRunning = false;
    }
  }

  function fileLabel(path: string): string {
    const trimmed = path.trim();
    if (!trimmed) return t('rejects.couldNotMove');
    const parts = trimmed.split(/[/\\]/);
    return parts[parts.length - 1] || trimmed;
  }

  async function openDestinationFolder() {
    const path = report?.destination_path ?? '';
    if (!path) return;
    openError = '';
    try {
      await openPath(path);
    } catch (error) {
      openError = errorText(error);
    }
  }

  function handleClose() {
    open = false;
    onClose?.();
  }
</script>

<Dialog
  bind:open
  onOpenChange={(next) => {
    if (next) return;
    if (isRunning) {
      open = true;
      return;
    }
    onClose?.();
  }}
>
  <DialogContent class="bg-background sm:max-w-[500px]">
    <DialogHeader>
      <DialogTitle class="flex items-center gap-2">
        <FolderOutput class="h-5 w-5 text-primary" />
        {t('rejects.title')}
      </DialogTitle>
    </DialogHeader>

    {#if report}
      <div class="space-y-3 py-2">
        <div class="flex items-center gap-2">
          {#if hasFailures}
            <CircleAlert class="h-5 w-5 text-destructive" />
          {:else}
            <CircleCheck class="h-5 w-5 text-foreground" />
          {/if}
          <p class="text-sm font-semibold text-foreground">
            {t('rejects.resultTitle')}
          </p>
        </div>
        <p class="text-xs leading-relaxed text-muted-foreground">
          {resultSummaryText}
        </p>

        {#if summary}
          <dl class="divide-y divide-border rounded-lg border bg-muted/30">
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.moved')}
              </dt>
              <dd class="text-sm font-semibold tabular-nums text-foreground">
                {summary.moved}
              </dd>
            </div>
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.renamed')}
              </dt>
              <dd class="text-sm font-semibold tabular-nums text-foreground">
                {summary.renamed}
              </dd>
            </div>
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.skipped')}
              </dt>
              <dd class="text-sm font-semibold tabular-nums text-foreground">
                {summary.skipped}
              </dd>
            </div>
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.failed')}
              </dt>
              <dd
                class={`text-sm font-semibold tabular-nums ${
                  summary.failed > 0 ? 'text-destructive' : 'text-foreground'
                }`}
              >
                {summary.failed}
              </dd>
            </div>
          </dl>
        {/if}

        {#if folderEntries.length > 0}
          <div class="space-y-1">
            <div
              class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('rejects.byFolder')}
            </div>
            <ul
              class="max-h-40 divide-y divide-border overflow-y-auto rounded-md border border-border"
            >
              {#each folderEntries as entry (entry.folder)}
                {@const folderText =
                  entry.folder === '.'
                    ? t('rejects.destinationRoot')
                    : entry.folder}
                <li
                  class="flex items-baseline justify-between gap-3 px-2.5 py-1.5 text-xs"
                >
                  <span
                    class="truncate font-medium text-foreground"
                    title={folderText}
                  >
                    {folderText}
                  </span>
                  <span class="shrink-0 tabular-nums text-muted-foreground">
                    {entry.count}
                  </span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if report.destination_path}
          <div class="space-y-1">
            <div
              class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('rejects.destination')}
            </div>
            <p
              class="break-all rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground"
              title={report.destination_path}
            >
              {report.destination_path}
            </p>
          </div>
        {/if}

        {#if report.failures.length > 0}
          <div class="space-y-1">
            <div
              class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('rejects.couldNotMove')}
            </div>
            <ul
              class="max-h-40 divide-y divide-border overflow-y-auto rounded-md border"
            >
              {#each report.failures as failure, index (`${failure.path}-${index}`)}
                <li class="px-2.5 py-2">
                  <div class="truncate text-xs font-medium text-foreground">
                    {fileLabel(failure.path)}
                  </div>
                  {#if failure.reason}
                    <p
                      class="mt-0.5 text-[11px] leading-relaxed text-muted-foreground"
                    >
                      {failure.reason}
                    </p>
                  {/if}
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if openError}
          <p class="text-xs text-destructive">{openError}</p>
        {/if}
      </div>
    {:else if isRunning}
      <div
        class="flex flex-col items-center justify-center space-y-4 py-8"
        role="status"
      >
        <div
          class="h-8 w-8 animate-spin rounded-full border-b-2 border-primary"
        ></div>
        <p class="text-sm font-medium text-muted-foreground">
          {t('rejects.moving')}
        </p>
      </div>
    {:else if estimateLoading}
      <div
        class="flex flex-col items-center justify-center space-y-4 py-8"
        role="status"
      >
        <div
          class="h-8 w-8 animate-spin rounded-full border-b-2 border-primary"
        ></div>
        <p class="text-sm font-medium text-muted-foreground">
          {t('rejects.loading')}
        </p>
      </div>
    {:else}
      <div class="space-y-4 py-2">
        {#if runError}
          <div
            class="space-y-1 rounded-lg border border-border bg-destructive/5 p-3"
            role="alert"
          >
            <p class="text-xs font-semibold text-foreground">{runError}</p>
            {#if runErrorDetail}
              <p class="text-xs leading-relaxed text-muted-foreground">
                {runErrorDetail}
              </p>
            {/if}
          </div>
        {/if}

        {#if !folderRoot}
          <div class="space-y-1 text-center" role="status">
            <p class="text-sm font-semibold text-foreground">
              {t('rejects.noFolderTitle')}
            </p>
            <p class="text-xs text-muted-foreground">
              {t('rejects.noFolderBody')}
            </p>
          </div>
        {:else if estimateError}
          <div class="space-y-1 text-center" role="alert">
            <p class="text-sm font-semibold text-foreground">
              {t('rejects.errorTitle')}
            </p>
            <p class="text-xs text-muted-foreground">
              {estimateError || t('rejects.errorFallback')}
            </p>
          </div>
        {:else if isEmpty}
          <div class="space-y-1 text-center" role="status">
            <p class="text-sm font-semibold text-foreground">
              {t('rejects.emptyTitle')}
            </p>
            <p class="text-xs text-muted-foreground">
              {t('rejects.emptyBody')}
            </p>
          </div>
        {:else if estimate}
          <div class="space-y-2">
            <Label
              class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('rejects.destination')}
            </Label>
            <div
              class="grid grid-cols-1 gap-2"
              role="radiogroup"
              aria-label={t('rejects.destination')}
            >
              <button
                type="button"
                role="radio"
                aria-checked={destination === 'rejected_subfolder'}
                class={`flex min-h-11 flex-col items-start rounded-lg border p-3 text-left transition-all ${
                  destination === 'rejected_subfolder'
                    ? 'border-primary bg-primary/10 ring-1 ring-primary'
                    : 'border-border bg-card hover:bg-accent'
                }`}
                onclick={() => selectDestination('rejected_subfolder')}
              >
                <span class="text-xs font-semibold text-foreground">
                  {t('rejects.destinationRejectedLabel')}
                </span>
                <span
                  class="mt-1 text-[11px] leading-relaxed text-muted-foreground"
                >
                  {t('rejects.destinationRejectedHelp')}
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={false}
                aria-disabled="true"
                disabled
                class="flex min-h-11 cursor-not-allowed flex-col items-start rounded-lg border border-border bg-muted/30 p-3 text-left opacity-60"
              >
                <span class="text-xs font-semibold text-foreground">
                  {t('rejects.destinationOsTrashLabel')}
                </span>
                <span
                  class="mt-1 text-[11px] leading-relaxed text-muted-foreground"
                >
                  {t('rejects.destinationOsTrashHelp')}
                </span>
              </button>
            </div>
          </div>

          <dl class="divide-y divide-border rounded-lg border bg-muted/30">
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.rejectCountLabel')}
              </dt>
              <dd class="text-sm font-semibold tabular-nums text-foreground">
                {estimate.reject_count}
              </dd>
            </div>
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.fileCountLabel')}
              </dt>
              <dd class="text-sm font-semibold tabular-nums text-foreground">
                {estimate.file_count}
              </dd>
            </div>
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <dt class="text-xs text-muted-foreground">
                {t('rejects.sizeLabel')}
              </dt>
              <dd class="text-sm font-semibold tabular-nums text-foreground">
                {formatBytesCompact(estimate.total_bytes)}
              </dd>
            </div>
          </dl>

          {#if estimate.destination_path}
            <div class="space-y-1">
              <div
                class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {t('rejects.destination')}
              </div>
              <p
                class="break-all rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground"
                title={estimate.destination_path}
              >
                {estimate.destination_path}
              </p>
            </div>
          {/if}
        {/if}
      </div>
    {/if}

    <DialogFooter>
      {#if report}
        {#if report.destination_path}
          <Button
            variant="outline"
            class="min-h-11"
            onclick={openDestinationFolder}
          >
            <FolderOpen class="h-4 w-4" />
            {t('rejects.openFolder')}
          </Button>
        {/if}
        <Button class="min-h-11" autofocus onclick={handleClose}>
          {t('rejects.done')}
        </Button>
      {:else}
        <Button
          variant="outline"
          class="min-h-11"
          disabled={isRunning}
          autofocus
          bind:ref={cancelButton}
          onclick={handleClose}
        >
          {t('common.cancel')}
        </Button>
        <Button class="min-h-11" disabled={!canConfirm} onclick={handleConfirm}>
          {t('rejects.confirmAction')}
        </Button>
      {/if}
    </DialogFooter>
  </DialogContent>
</Dialog>

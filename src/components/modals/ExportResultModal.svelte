<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { openPath } from '@tauri-apps/plugin-opener';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import type { ExportReport } from '../../types/photo';
  import {
    byFolderEntries,
    fileKindBreakdown,
    formatDecimalGb,
    type ExportFileKind,
  } from '$lib/exportOptions';
  import { t, type MessageKey } from '$lib/i18n';

  let {
    open = $bindable(false),
    report = null,
    destination = '',
    mode = 'copy',
    freeSpaceBytes = null,
    freeSpaceLabel: freeSpaceLabelProp = '',
    onClose,
  }: {
    open: boolean;
    report?: ExportReport | null;
    destination?: string;
    mode?: 'copy' | 'move';
    freeSpaceBytes?: number | null;
    freeSpaceLabel?: string;
    onClose: () => void;
  } = $props();

  let openError = $state('');

  const transferred = $derived(report ? report.copied + report.renamed : 0);
  const transferLabel = $derived(
    mode === 'move' ? t('exportResult.moved') : t('exportResult.copied'),
  );
  const hasFailures = $derived((report?.failed ?? 0) > 0);
  const cancelled = $derived(report?.cancelled ?? false);
  const kindBreakdown = $derived(fileKindBreakdown(report));
  const folderBreakdown = $derived(byFolderEntries(report));

  const freeSpaceDisplay = $derived.by(() => {
    if (freeSpaceLabelProp?.trim()) return freeSpaceLabelProp.trim();
    if (
      typeof freeSpaceBytes === 'number' &&
      Number.isFinite(freeSpaceBytes) &&
      freeSpaceBytes >= 0
    ) {
      return formatDecimalGb(freeSpaceBytes);
    }
    return '';
  });

  const kindLabels: Record<ExportFileKind, MessageKey> = {
    raw: 'exportResult.kindRaw',
    jpeg: 'exportResult.kindJpeg',
    heic: 'exportResult.kindHeic',
    other: 'exportResult.kindOther',
  };

  const summaryStrip = $derived.by(() => {
    if (!report) return '';
    const params = {
      transfer: transferLabel,
      copied: report.copied,
      skipped: report.skipped,
      failed: report.failed,
    };
    return report.renamed > 0
      ? t('exportResult.summaryStripRenamed', {
          ...params,
          renamed: report.renamed,
        })
      : t('exportResult.summaryStrip', params);
  });

  const title = $derived.by(() => {
    if (!report) return t('exportResult.titleComplete');
    if (cancelled) return t('exportResult.titleCancelled');
    if (!hasFailures) return t('exportResult.titleComplete');
    if (transferred === 0 && report.skipped === 0)
      return t('exportResult.titleFailed');
    return t('exportResult.titleFinishedWithErrors');
  });

  const summary = $derived.by(() => {
    if (!report) return '';
    if (cancelled) {
      return t('exportResult.summaryCancelled', {
        transferred,
        total: report.total,
      });
    }
    if (!hasFailures) return t('exportResult.summaryComplete');
    if (transferred === 0 && report.skipped === 0) {
      return t('exportResult.summaryFailedAll');
    }
    return t('exportResult.summaryPartial');
  });

  $effect(() => {
    if (open) openError = '';
  });

  function fileLabel(path: string): string {
    const trimmed = path.trim();
    if (!trimmed) return t('exportResult.exportFallbackLabel');
    const parts = trimmed.split(/[/\\]/);
    return parts[parts.length - 1] || trimmed;
  }

  async function openFolder() {
    if (!destination) return;
    openError = '';
    try {
      await openPath(destination);
    } catch (error) {
      openError = error instanceof Error ? error.message : String(error);
    }
  }

  function handleDone() {
    open = false;
    onClose();
  }
</script>

<Dialog bind:open onOpenChange={(next) => !next && onClose()}>
  <DialogContent class="bg-background sm:max-w-lg">
    <DialogHeader>
      <DialogTitle class="flex items-center gap-2">
        {#if hasFailures || cancelled}
          <CircleAlert class="h-5 w-5 text-destructive" />
        {:else}
          <CircleCheck class="h-5 w-5 text-foreground" />
        {/if}
        {title}
      </DialogTitle>
      <DialogDescription class="text-left">{summary}</DialogDescription>
    </DialogHeader>

    {#if report}
      <div class="space-y-3">
        <div
          class="flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-[11px] tabular-nums text-muted-foreground"
          role="status"
        >
          {summaryStrip}
        </div>
        <dl class="divide-y divide-border rounded-lg border bg-muted/30">
          <div class="flex items-baseline justify-between gap-3 px-3 py-2">
            <dt class="text-xs text-muted-foreground">{transferLabel}</dt>
            <dd class="text-sm font-semibold tabular-nums text-foreground">
              {report.copied}
            </dd>
          </div>
          <div class="flex items-baseline justify-between gap-3 px-3 py-2">
            <dt class="text-xs text-muted-foreground">
              {t('exportResult.renamed')}
            </dt>
            <dd class="text-sm font-semibold tabular-nums text-foreground">
              {report.renamed}
            </dd>
          </div>
          <div class="flex items-baseline justify-between gap-3 px-3 py-2">
            <dt class="text-xs text-muted-foreground">
              {t('exportResult.skipped')}
            </dt>
            <dd class="text-sm font-semibold tabular-nums text-foreground">
              {report.skipped}
            </dd>
          </div>
          <div class="flex items-baseline justify-between gap-3 px-3 py-2">
            <dt class="text-xs text-muted-foreground">
              {t('exportResult.failed')}
            </dt>
            <dd
              class={`text-sm font-semibold tabular-nums ${
                report.failed > 0 ? 'text-destructive' : 'text-foreground'
              }`}
            >
              {report.failed}
            </dd>
          </div>
        </dl>

        {#if kindBreakdown.length > 0}
          <div
            class="flex flex-wrap gap-1.5"
            aria-label={t('exportResult.fileKinds')}
          >
            {#each kindBreakdown as entry (entry.kind)}
              <span
                class="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
              >
                <span class="font-medium text-foreground"
                  >{t(kindLabels[entry.kind])}</span
                >
                {entry.count}
              </span>
            {/each}
          </div>
        {/if}

        {#if folderBreakdown.length > 0}
          <div class="space-y-1">
            <div
              class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('exportResult.byFolder')}
            </div>
            <ul
              class="max-h-40 divide-y divide-border overflow-y-auto rounded-md border border-border"
            >
              {#each folderBreakdown as entry (entry.folder)}
                {@const folderText =
                  entry.folder === '.'
                    ? t('exportResult.destinationRoot')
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

        {#if destination}
          <div class="space-y-1">
            <div
              class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('exportResult.destination')}
            </div>
            <p
              class="break-all rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground"
              title={destination}
            >
              {destination}
            </p>
          </div>
        {/if}

        {#if freeSpaceDisplay}
          <p
            class="text-[11px] tabular-nums text-muted-foreground"
            role="status"
          >
            {t('exportResult.freeSpaceRemaining', {
              label: freeSpaceDisplay,
            })}
          </p>
        {/if}

        {#if report.failures.length > 0}
          <div class="space-y-1">
            <div
              class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {t('exportResult.couldNotExport')}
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
    {/if}

    <DialogFooter>
      {#if destination}
        <Button variant="outline" onclick={openFolder}>
          <FolderOpen class="h-4 w-4" />
          {t('exportResult.openFolder')}
        </Button>
      {/if}
      <Button onclick={handleDone}>{t('exportResult.done')}</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

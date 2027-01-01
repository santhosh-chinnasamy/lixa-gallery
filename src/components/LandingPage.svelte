<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    recentFolders,
    isLoading,
    folderSessions,
  } from '../stores/galleryStore';
  import { getSession } from '../lib/sessionState';
  import {
    fetchRecentFolderSummaries,
    formatTotalBytes,
    summarizeSessionCounts,
    type RecentFolderSummary,
  } from '../lib/recentSessions';
  import { loadPhotos, loadPath } from './common/ImageOperations';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import { folderDisplayName } from '../lib/pathMatch';
  import { t, tp } from '$lib/i18n';

  let recentSummaries = $state<Record<string, RecentFolderSummary>>({});
  let summaryRequestId = 0;

  $effect(() => {
    const paths = $recentFolders;
    const requestId = ++summaryRequestId;
    let cancelled = false;

    if (paths.length === 0) {
      recentSummaries = {};
      return;
    }

    void fetchRecentFolderSummaries(paths).then((summaries) => {
      if (cancelled || requestId !== summaryRequestId) return;
      const next: Record<string, RecentFolderSummary> = {};
      for (const summary of summaries) {
        if (summary && typeof summary.path === 'string') {
          next[summary.path] = summary;
        }
      }
      recentSummaries = next;
    });

    return () => {
      cancelled = true;
    };
  });

  const handleOpenFolder = () => {
    loadPhotos();
  };

  const handleRecentClick = (path: string) => {
    // Always re-probe from Home, even when the path still matches
    // `$currentFolder` or a disconnected source is flagged.
    loadPath(path, true, true);
  };
</script>

<div class="flex h-full items-center justify-center overflow-y-auto p-4">
  <div class="w-full max-w-xl px-6">
    <p class="text-xl font-semibold tracking-tight text-foreground">
      {t('home.tagline')}
    </p>

    <div class="mt-5 flex flex-wrap items-center gap-3">
      <Button
        onclick={handleOpenFolder}
        class="h-9 gap-1.5 px-3 text-sm font-medium"
        disabled={$isLoading}
      >
        <FolderOpenIcon size={16} />
        {t('common.openFolder')}
      </Button>
      {#if $recentFolders.length === 0}
        <p class="text-sm text-muted-foreground">
          {t('home.openFolderHint')}
        </p>
      {/if}
    </div>

    {#if $recentFolders.length > 0}
      <div class="mt-8 w-full">
        <div
          class="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
        >
          {t('home.recentSessions')}
        </div>

        <div class="flex flex-col gap-2">
          {#each $recentFolders as path (path)}
            {@const session = getSession($folderSessions, path)}
            {@const counts = summarizeSessionCounts(session)}
            {@const summary = recentSummaries[path]}
            {@const offline = summary ? !summary.exists : false}
            <button
              type="button"
              onclick={() => handleRecentClick(path)}
              class="group flex w-full flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-left text-card-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
              disabled={$isLoading}
              title={path}
            >
              <span class="flex w-full items-start justify-between gap-3">
                <span class="flex min-w-0 flex-col gap-0.5">
                  <span class="flex min-w-0 items-center gap-2">
                    <span class="truncate text-sm font-medium text-foreground">
                      {folderDisplayName(path)}
                    </span>
                    {#if offline}
                      <span
                        class="shrink-0 rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
                      >
                        {t('home.offline')}
                      </span>
                    {/if}
                  </span>
                  <span class="truncate text-xs text-muted-foreground">
                    {path}
                  </span>
                </span>
                <span class="flex shrink-0 items-center gap-1.5 pt-0.5 text-xs">
                  {#if !offline && session}
                    <span class="font-medium text-foreground">
                      {t('home.resume')}
                    </span>
                    <ChevronRightIcon size={14} class="text-muted-foreground" />
                  {:else}
                    <ChevronRightIcon size={14} class="text-muted-foreground" />
                  {/if}
                </span>
              </span>

              {#if summary?.has_stats}
                {#if summary.frame_count === 0 && (summary.subfolder_count ?? 0) === 0}
                  <span class="text-xs text-muted-foreground">
                    {t('home.openToCountSubfolders')}
                  </span>
                {:else}
                  <span
                    class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground"
                  >
                    <span>
                      {tp(
                        summary.frame_count,
                        'home.frameCount.one',
                        'home.frameCount.other',
                      )}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {tp(
                        summary.file_count,
                        'home.fileCount.one',
                        'home.fileCount.other',
                      )}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span class="tabular-nums">
                      {formatTotalBytes(summary.total_bytes)}
                    </span>
                    {#if (summary.subfolder_count ?? 0) > 0}
                      <span aria-hidden="true">·</span>
                      <span>
                        {tp(
                          summary.subfolder_count ?? 0,
                          'home.subfolderCount.one',
                          'home.subfolderCount.other',
                        )}
                      </span>
                    {/if}
                    {#if summary.pair_count > 0}
                      <span aria-hidden="true">·</span>
                      <span>
                        {t('home.pairCount', { count: summary.pair_count })}
                      </span>
                    {/if}
                    {#if summary.heic_count > 0}
                      <span aria-hidden="true">·</span>
                      <span>
                        {t('home.heicCount', { count: summary.heic_count })}
                      </span>
                    {/if}
                  </span>
                {/if}
              {/if}

              {#if session}
                <span
                  class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
                >
                  <span class="tabular-nums">
                    {t('home.picksCount', { count: counts.picks })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span class="tabular-nums">
                    {t('home.rejectsCount', { count: counts.rejects })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span class="tabular-nums">
                    {t('home.unflaggedCount', { count: counts.unflagged })}
                  </span>
                  {#if counts.culledPercent !== null}
                    <span aria-hidden="true">·</span>
                    <span class="font-medium tabular-nums text-foreground">
                      {t('home.culledPercent', {
                        percent: counts.culledPercent,
                      })}
                    </span>
                  {/if}
                </span>
              {/if}

              {#if summary?.exists && summary.free_space_label}
                <span class="text-[11px] text-muted-foreground">
                  {t('home.freeSpace', { label: summary.free_space_label })}
                </span>
              {/if}
            </button>
          {/each}
        </div>
      </div>
    {/if}
  </div>
</div>

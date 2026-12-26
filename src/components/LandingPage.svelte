<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import {
    recentFolders,
    isLoading,
    folderSessions,
  } from '../stores/galleryStore';
  import { formatResumeProgress, getSession } from '../lib/sessionState';
  import { loadPhotos, loadPath } from './common/ImageOperations';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import { folderDisplayName } from '../lib/pathMatch';
  import { t } from '$lib/i18n';

  const handleOpenFolder = () => {
    loadPhotos();
  };

  const handleRecentClick = (path: string) => {
    loadPath(path);
  };
</script>

<div class="flex h-full items-center justify-center overflow-y-auto p-4">
  <div class="w-full max-w-lg px-6">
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

        <div class="divide-y divide-border border-y">
          {#each $recentFolders as path (path)}
            {@const session = getSession($folderSessions, path)}
            {@const progress = session ? formatResumeProgress(session) : ''}
            <button
              onclick={() => handleRecentClick(path)}
              class="group flex w-full items-center justify-between gap-3 px-2 py-2 text-left transition-colors hover:bg-accent disabled:opacity-50"
              disabled={$isLoading}
              title={path}
            >
              <span class="flex min-w-0 flex-col">
                <span class="truncate text-sm font-medium text-foreground">
                  {folderDisplayName(path)}
                </span>
                <span class="truncate text-xs text-muted-foreground">
                  {path}
                </span>
              </span>
              <span class="flex shrink-0 items-center gap-2">
                {#if progress}
                  <span class="text-[11px] tabular-nums text-muted-foreground">
                    {t('home.resumeProgress', { progress })}
                  </span>
                {/if}
                <ChevronRightIcon
                  size={16}
                  class="shrink-0 text-muted-foreground"
                />
              </span>
            </button>
          {/each}
        </div>
      </div>
    {/if}
  </div>
</div>

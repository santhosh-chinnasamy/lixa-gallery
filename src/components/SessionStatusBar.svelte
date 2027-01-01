<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    photos,
    cullFlags,
    currentFolder,
    folderTree,
    autoAdvance,
    groupingMode,
    groupingStats,
    stacksOnly,
    burstGapMs,
  } from '../stores/galleryStore';
  import {
    BURST_GAP_OPTIONS_MS,
    type BurstGapMs,
    type GroupingMode,
  } from '$lib/photoGroups';
  import { Switch } from '$lib/components/ui/switch';
  import Layers from '@lucide/svelte/icons/layers';
  import Copy from '@lucide/svelte/icons/copy';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import { t, tp } from '$lib/i18n';
  import { shortenFolderPath } from '../lib/pathMatch';

  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let groupingOpen = $state(false);
  let groupingRoot = $state<HTMLElement | null>(null);

  const total = $derived($photos.length);

  const displayedFolderPath = $derived(
    shortenFolderPath($currentFolder ?? '', {
      rootPath: $folderTree?.path ?? null,
    }),
  );

  const burstTotal = $derived(
    $groupingStats.burstStackCount + $groupingStats.bracketCount,
  );

  const groupingTriggerLabel = $derived.by(() => {
    if ($groupingMode === 'bursts') {
      return burstTotal > 0
        ? t('grouping.groupBurstsCount', { count: burstTotal })
        : t('grouping.groupBursts');
    }
    if ($groupingMode === 'duplicates') {
      return $groupingStats.duplicateStackCount > 0
        ? t('grouping.groupDuplicatesCount', {
            count: $groupingStats.duplicateStackCount,
          })
        : t('grouping.groupDuplicates');
    }
    return t('grouping.groupOff');
  });

  const groupingOptions: { value: GroupingMode; label: string }[] = [
    { value: 'off', label: t('grouping.modeOff') },
    { value: 'bursts', label: t('grouping.modeBursts') },
    { value: 'duplicates', label: t('grouping.modeDuplicates') },
  ];

  const picked = $derived.by(() => {
    let count = 0;
    for (const photo of $photos) {
      if ($cullFlags.get(photo.path) === 'picked') count++;
    }
    return count;
  });

  const rejected = $derived.by(() => {
    let count = 0;
    for (const photo of $photos) {
      if ($cullFlags.get(photo.path) === 'rejected') count++;
    }
    return count;
  });

  const unreadable = $derived.by(() => {
    let count = 0;
    for (const photo of $photos) {
      if (photo.unreadable_reason?.trim()) count++;
    }
    return count;
  });

  async function handleCopyPath() {
    const path = $currentFolder;
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      copied = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied = false;
      }, 1500);
    } catch {
      copied = false;
    }
  }

  function handleGroupingKeydown(event: KeyboardEvent) {
    if (!groupingOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      groupingOpen = false;
    }
  }

  function handleGroupingOutsideClick(event: MouseEvent) {
    if (!groupingOpen) return;
    const target = event.target;
    if (target instanceof Node && groupingRoot?.contains(target)) return;
    groupingOpen = false;
  }

  onDestroy(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });
</script>

<svelte:window
  onkeydowncapture={handleGroupingKeydown}
  onclick={handleGroupingOutsideClick}
/>

<div
  class="flex h-6 shrink-0 items-center justify-between gap-4 border-t bg-background px-3 text-[11px] tabular-nums text-muted-foreground"
>
  <button
    type="button"
    class="flex min-w-0 items-center gap-2 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
    title={$currentFolder ?? undefined}
    aria-label={copied ? t('statusBar.copied') : t('statusBar.copyFolderPath')}
    onclick={handleCopyPath}
  >
    {#if copied}
      <span class="shrink-0">{t('statusBar.copied')}</span>
    {:else}
      <span class="truncate">{displayedFolderPath}</span>
    {/if}
  </button>

  <div class="flex shrink-0 items-center gap-3">
    <div class="relative" bind:this={groupingRoot}>
      <button
        type="button"
        class={`flex items-center gap-1 whitespace-nowrap transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] ${
          $groupingMode !== 'off' ? 'font-medium text-foreground' : ''
        }`}
        aria-expanded={groupingOpen}
        aria-haspopup="true"
        aria-label={t('grouping.label')}
        title={t('grouping.label')}
        onclick={() => (groupingOpen = !groupingOpen)}
      >
        {#if $groupingMode === 'duplicates'}
          <Copy size={12} aria-hidden="true" class="shrink-0" />
        {:else}
          <Layers size={12} aria-hidden="true" class="shrink-0" />
        {/if}
        <span>{groupingTriggerLabel}</span>
        <ChevronUp size={12} aria-hidden="true" class="shrink-0" />
      </button>

      {#if groupingOpen}
        <div
          class="absolute bottom-full right-0 z-30 mb-1.5 w-[264px] rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-md"
          role="region"
          aria-label={t('grouping.label')}
        >
          <div class="space-y-3">
            <div class="space-y-1.5">
              <div class="text-[11px] font-medium text-foreground">
                {t('grouping.label')}
              </div>
              <div
                class="flex h-8 items-center rounded-md border bg-muted/40 p-0.5"
                role="group"
                aria-label={t('grouping.label')}
              >
                {#each groupingOptions as option (option.value)}
                  <button
                    type="button"
                    class={`h-full flex-1 rounded px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] ${
                      $groupingMode === option.value
                        ? 'shadow-xs bg-background text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                    aria-pressed={$groupingMode === option.value}
                    onclick={() => groupingMode.set(option.value)}
                  >
                    {option.label}
                  </button>
                {/each}
              </div>
            </div>

            {#if $groupingMode !== 'off'}
              <div class="flex items-center justify-between gap-3">
                <div class="min-w-0">
                  <div class="text-[11px] font-medium text-foreground">
                    {t('grouping.stacksOnly')}
                  </div>
                  <p class="text-[11px] text-muted-foreground">
                    {t('grouping.stacksOnlyHelp')}
                  </p>
                </div>
                <Switch
                  checked={$stacksOnly}
                  aria-label={t('grouping.stacksOnly')}
                  class="focus-visible:ring-[var(--lx-accent)]"
                  onCheckedChange={(value) => stacksOnly.set(value)}
                />
              </div>
            {/if}

            {#if $groupingMode === 'bursts'}
              <div class="space-y-1.5">
                <div class="text-[11px] font-medium text-foreground">
                  {t('grouping.burstGap')}
                </div>
                <div
                  class="flex h-8 items-center rounded-md border bg-muted/40 p-0.5"
                  role="group"
                  aria-label={t('grouping.burstGap')}
                >
                  {#each BURST_GAP_OPTIONS_MS as gap (gap)}
                    <button
                      type="button"
                      class={`h-full flex-1 rounded px-2 text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] ${
                        $burstGapMs === gap
                          ? 'shadow-xs bg-background text-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                      aria-pressed={$burstGapMs === gap}
                      onclick={() => burstGapMs.set(gap as BurstGapMs)}
                    >
                      {`${gap / 1000}s`}
                    </button>
                  {/each}
                </div>
                <p class="text-[11px] text-muted-foreground">
                  {t('grouping.burstStats', {
                    bursts: $groupingStats.burstStackCount,
                    brackets: $groupingStats.bracketCount,
                  })}
                </p>
              </div>
            {:else if $groupingMode === 'duplicates'}
              <p class="text-[11px] text-muted-foreground">
                {#if $groupingStats.isHashing}
                  {t('grouping.duplicateAnalyzing')}
                {:else}
                  {tp(
                    $groupingStats.duplicateStackCount,
                    'grouping.duplicateStacks.one',
                    'grouping.duplicateStacks.other',
                  )}{#if $groupingStats.hashedCount < $groupingStats.totalCount}
                    · {t('grouping.duplicateCoverage', {
                      hashed: $groupingStats.hashedCount,
                      total: $groupingStats.totalCount,
                    })}{/if}
                {/if}
              </p>
            {/if}
          </div>
        </div>
      {/if}
    </div>

    <span class="shrink-0 whitespace-nowrap">
      {tp(total, 'photo.one', 'photo.other')} · {tp(
        picked,
        'pickedCount.one',
        'pickedCount.other',
      )} · {tp(
        rejected,
        'rejectedCount.one',
        'rejectedCount.other',
      )}{#if unreadable > 0}
        · {tp(unreadable, 'unreadableCount.one', 'unreadableCount.other')}{/if}
      · {t('statusBar.advance')}
      {$autoAdvance ? t('statusBar.on') : t('statusBar.off')}
    </span>
  </div>
</div>

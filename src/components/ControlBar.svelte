<script lang="ts">
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Slider } from '$lib/components/ui/slider';
  import * as Select from '$lib/components/ui/select';
  import * as Sidebar from '$lib/components/ui/sidebar';
  import Search from '@lucide/svelte/icons/search';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import FolderOutput from '@lucide/svelte/icons/folder-output';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import { Button } from '$lib/components/ui/button';
  import Breadcrumbs from './Breadcrumbs.svelte';
  import {
    searchQuery,
    sortBy,
    sortOrder,
    gridSize,
    gridFit,
    cullFilter,
    autoAdvance,
    type SortOption,
    type CullFilter,
  } from '../stores/galleryStore';
  import {
    labelFilter,
    labelSwatchClass,
    minRatingFilter,
  } from '../stores/photoMarksStore';
  import type { ColorLabel } from '../types/photo';
  import { loadPhotos } from './common/ImageOperations';
  import Play from '@lucide/svelte/icons/play';
  import { t, tp } from '$lib/i18n';

  let {
    onStartSlideshow,
    canStartSlideshow = false,
    photoCount = 0,
    pickedCount = 0,
    onMoveRejects,
    rejectedCount = 0,
  }: {
    onStartSlideshow?: () => void;
    canStartSlideshow?: boolean;
    photoCount?: number;
    pickedCount?: number;
    onMoveRejects?: () => void;
    rejectedCount?: number;
  } = $props();

  const filterOptions: { value: CullFilter; label: string }[] = [
    { value: 'all', label: t('toolbar.filterAll') },
    { value: 'picked', label: t('toolbar.filterPicked') },
    { value: 'rejected', label: t('toolbar.filterRejected') },
    { value: 'unflagged', label: t('toolbar.filterUnflagged') },
  ];

  const sortOptions: { value: SortOption; label: string }[] = [
    { value: 'name', label: t('toolbar.sortName') },
    { value: 'date', label: t('toolbar.sortDate') },
    { value: 'size', label: t('toolbar.sortSize') },
  ];

  const labelOptions: { value: ColorLabel; label: string }[] = [
    { value: 'red', label: t('marks.labelRed') },
    { value: 'yellow', label: t('marks.labelYellow') },
    { value: 'green', label: t('marks.labelGreen') },
    { value: 'blue', label: t('marks.labelBlue') },
    { value: 'purple', label: t('marks.labelPurple') },
  ];

  const ratingOptions = [0, 1, 2, 3, 4, 5];

  let selectedSortOption = $derived(
    sortOptions.find((opt) => opt.value === $sortBy) || sortOptions[0],
  );

  let showViewOptions = $state(false);
  let viewOptionsRef = $state<HTMLElement | null>(null);

  function handleSearchInput(e: Event) {
    searchQuery.set((e.target as HTMLInputElement).value);
  }

  function toggleSortOrder() {
    sortOrder.update((current) => (current === 'asc' ? 'desc' : 'asc'));
  }

  function handleViewOptionsKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && showViewOptions) {
      showViewOptions = false;
    }
  }

  // Close on click (not pointerdown) so the portalled Sort menu can
  // register its selection click before this panel unmounts.
  function handleViewOptionsOutsideClick(event: MouseEvent) {
    if (!showViewOptions) return;
    const target = event.target;
    if (target instanceof Node && viewOptionsRef?.contains(target)) return;
    if (
      target instanceof Element &&
      target.closest('[data-bits-floating-content-wrapper]')
    )
      return;
    showViewOptions = false;
  }
</script>

<svelte:window
  onkeydown={handleViewOptionsKeydown}
  onclick={handleViewOptionsOutsideClick}
/>

<div
  class="sticky top-0 z-20 flex min-h-10 flex-wrap items-center justify-between gap-2 border-b bg-card px-2.5 md:flex-nowrap lg:px-3"
>
  <!-- Left: sidebar toggle + breadcrumbs -->
  <div class="flex min-w-0 items-center gap-1.5">
    <Sidebar.Trigger class="h-8 w-8 shrink-0 max-md:h-9 max-md:w-9" />
    <div class="min-w-0 flex-1 overflow-hidden [&>nav]:px-0 [&>nav]:py-0">
      <Breadcrumbs />
    </div>
    {#if photoCount > 0}
      <span
        class="hidden shrink-0 text-[11px] tabular-nums text-muted-foreground lg:inline"
        title={t('toolbar.pickedInThisFolder')}
      >
        {tp(pickedCount, 'pickedCount.one', 'pickedCount.other')} / {photoCount}
      </span>
    {/if}
  </div>

  <div
    class="hidden min-w-0 flex-1 self-stretch md:block"
    data-tauri-drag-region
    aria-hidden="true"
  ></div>

  <!-- Center/left: cull filter + Advance -->
  <div class="flex shrink-0 items-center gap-1.5">
    <div
      class="flex items-center rounded-md border bg-background"
      role="group"
      aria-label={t('toolbar.cullFilter')}
    >
      {#each filterOptions as option (option.value)}
        <button
          type="button"
          class={`h-8 min-w-8 whitespace-nowrap rounded px-2.5 text-[11px] font-medium transition-colors max-md:h-9 max-md:min-w-9 ${
            $cullFilter === option.value
              ? 'bg-primary/10 text-primary'
              : 'text-muted-foreground hover:text-foreground'
          }`}
          aria-pressed={$cullFilter === option.value}
          onclick={() => cullFilter.set(option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>

    <button
      type="button"
      class={`h-8 min-w-8 shrink-0 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition-colors max-md:h-9 max-md:min-w-9 ${
        $autoAdvance
          ? 'border-primary/30 bg-primary/10 text-primary'
          : 'bg-background text-muted-foreground hover:text-foreground'
      }`}
      aria-pressed={$autoAdvance}
      title={t('toolbar.advanceTitle')}
      onclick={() => autoAdvance.set(!$autoAdvance)}
    >
      {t('toolbar.advance')}
    </button>
  </div>

  <!-- Right: Open Folder, View options (slideshow lives in View options) -->
  <div class="flex shrink-0 items-center gap-1.5">
    <Button
      onclick={() => loadPhotos()}
      variant="outline"
      size="sm"
      class="h-8 min-w-8 shrink-0 gap-1.5 bg-background px-2 text-[11px] font-medium max-md:h-9 max-md:min-w-9"
      title={t('toolbar.openFolderTitle')}
    >
      <FolderOpen size={14} />
      <span class="hidden whitespace-nowrap sm:inline"
        >{t('toolbar.openFolder')}</span
      >
    </Button>

    <div class="relative shrink-0" bind:this={viewOptionsRef}>
      <Button
        variant={showViewOptions ? 'secondary' : 'outline'}
        size="icon"
        class="h-8 w-8 shrink-0 bg-background px-0 max-md:h-9 max-md:w-9"
        aria-label={t('toolbar.viewOptions')}
        aria-expanded={showViewOptions}
        aria-haspopup="true"
        title={t('toolbar.viewOptions')}
        onclick={() => (showViewOptions = !showViewOptions)}
      >
        <MoreHorizontal size={16} />
      </Button>

      {#if showViewOptions}
        <div
          class="absolute right-0 top-full z-30 mt-1.5 w-[280px] space-y-3 rounded-md border bg-background p-3 shadow-md"
          role="region"
          aria-label={t('toolbar.viewOptions')}
        >
          {#if canStartSlideshow}
            <button
              type="button"
              class="flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-xs font-medium transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--wb-accent)] max-md:h-9"
              onclick={() => {
                showViewOptions = false;
                onStartSlideshow?.();
              }}
              aria-label={t('toolbar.startSlideshowTitle')}
              title={t('toolbar.startSlideshowTitle')}
            >
              <Play size={13} class="fill-current" />
              <span class="flex-1 text-left">{t('toolbar.startSlideshow')}</span
              >
              <span class="text-[11px] tabular-nums text-muted-foreground"
                >S</span
              >
            </button>
          {/if}

          {#if onMoveRejects}
            <button
              type="button"
              class="flex min-h-9 w-full items-center gap-2 rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--wb-accent)] enabled:hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={rejectedCount === 0}
              aria-label={t('rejects.title')}
              title={t('rejects.title')}
              onclick={() => {
                showViewOptions = false;
                onMoveRejects?.();
              }}
            >
              <FolderOutput size={13} />
              <span class="flex-1 text-left">{t('rejects.title')}</span>
              {#if rejectedCount > 0}
                <span class="text-[11px] tabular-nums text-muted-foreground"
                  >{rejectedCount}</span
                >
              {/if}
            </button>
          {/if}

          <div class="space-y-1.5">
            <Label for="view-options-search" class="text-xs font-medium"
              >{t('toolbar.search')}</Label
            >
            <div class="relative">
              <Search
                class="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
              />
              <Input
                id="view-options-search"
                type="search"
                placeholder={t('toolbar.searchPlaceholder')}
                class="h-8 w-full bg-background pl-9 max-md:h-9"
                value={$searchQuery}
                oninput={handleSearchInput}
              />
            </div>
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs font-medium">{t('toolbar.sort')}</Label>
            <div class="flex items-center gap-2">
              <Select.Root
                type="single"
                value={$sortBy}
                onValueChange={(v) => {
                  if (v) sortBy.set(v as SortOption);
                }}
              >
                <Select.Trigger
                  class="h-8 flex-1 bg-background max-md:h-9"
                  aria-label={t('toolbar.sortBy')}
                >
                  {selectedSortOption.label}
                </Select.Trigger>
                <Select.Content>
                  {#each sortOptions as option (option.value)}
                    <Select.Item value={option.value}
                      >{option.label}</Select.Item
                    >
                  {/each}
                </Select.Content>
              </Select.Root>
              <Button
                variant="outline"
                size="icon"
                class="h-8 w-8 shrink-0 bg-background max-md:h-9 max-md:w-9"
                onclick={toggleSortOrder}
                aria-label={$sortOrder === 'asc'
                  ? t('toolbar.sortAscendingLabel')
                  : t('toolbar.sortDescendingLabel')}
                title={$sortOrder === 'asc'
                  ? t('toolbar.sortAscending')
                  : t('toolbar.sortDescending')}
              >
                {#if $sortOrder === 'asc'}
                  <ArrowUp class="h-4 w-4 text-muted-foreground" />
                {:else}
                  <ArrowDown class="h-4 w-4 text-muted-foreground" />
                {/if}
              </Button>
            </div>
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs font-medium">{t('toolbar.frame')}</Label>
            <div
              class="flex items-center rounded-md border bg-muted/40"
              role="group"
              aria-label={t('toolbar.thumbnailFraming')}
            >
              <button
                type="button"
                class={`h-8 min-w-8 flex-1 rounded px-2.5 text-xs font-medium transition-colors max-md:h-9 max-md:min-w-9 ${
                  $gridFit === 'fill'
                    ? 'shadow-xs bg-background text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                aria-pressed={$gridFit === 'fill'}
                onclick={() => gridFit.set('fill')}
                title={t('toolbar.fillTitle')}
              >
                {t('toolbar.fill')}
              </button>
              <button
                type="button"
                class={`h-8 min-w-8 flex-1 rounded px-2.5 text-xs font-medium transition-colors max-md:h-9 max-md:min-w-9 ${
                  $gridFit === 'fit'
                    ? 'shadow-xs bg-background text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                aria-pressed={$gridFit === 'fit'}
                onclick={() => gridFit.set('fit')}
                title={t('toolbar.fitTitle')}
              >
                {t('toolbar.fit')}
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs font-medium"
              >{t('toolbar.ratingFilter')}</Label
            >
            <div
              class="flex items-center rounded-md border bg-muted/40"
              role="group"
              aria-label={t('toolbar.ratingFilter')}
            >
              {#each ratingOptions as value (value)}
                <button
                  type="button"
                  class={`h-8 min-w-8 flex-1 rounded px-2 text-xs font-medium transition-colors max-md:h-9 max-md:min-w-9 ${
                    $minRatingFilter === value
                      ? 'shadow-xs bg-background text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                  aria-pressed={$minRatingFilter === value}
                  onclick={() => minRatingFilter.set(value)}
                >
                  {value === 0
                    ? t('toolbar.ratingAll')
                    : t('toolbar.ratingStars', { count: value })}
                </button>
              {/each}
            </div>
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs font-medium">{t('toolbar.labelFilter')}</Label
            >
            <div
              class="flex items-center gap-1.5"
              role="group"
              aria-label={t('toolbar.labelFilter')}
            >
              <button
                type="button"
                class={`h-8 min-w-8 rounded px-2 text-xs font-medium transition-colors max-md:h-9 max-md:min-w-9 ${
                  $labelFilter === 'all'
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                aria-pressed={$labelFilter === 'all'}
                onclick={() => labelFilter.set('all')}
              >
                {t('toolbar.labelAll')}
              </button>
              {#each labelOptions as option (option.value)}
                <button
                  type="button"
                  class={`flex h-8 w-8 items-center justify-center rounded-md border transition-colors max-md:h-9 max-md:w-9 ${
                    $labelFilter === option.value
                      ? 'border-primary/30 bg-primary/10'
                      : 'bg-background hover:bg-muted/60'
                  }`}
                  aria-pressed={$labelFilter === option.value}
                  aria-label={option.label}
                  title={option.label}
                  onclick={() => labelFilter.set(option.value)}
                >
                  <span
                    class={`h-2.5 w-2.5 rounded-full ${labelSwatchClass(option.value)}`}
                    aria-hidden="true"
                  ></span>
                </button>
              {/each}
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <Label class="text-xs font-medium"
                >{t('toolbar.thumbnailSize')}</Label
              >
              <span class="text-[11px] tabular-nums text-muted-foreground">
                {$gridSize}px
              </span>
            </div>
            <Slider
              type="single"
              value={$gridSize}
              max={400}
              min={100}
              step={10}
              class="w-full cursor-ew-resize"
              onValueChange={(v) => gridSize.set(v)}
            />
          </div>
        </div>
      {/if}
    </div>
  </div>
</div>

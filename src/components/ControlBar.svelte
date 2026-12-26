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
  import { loadPhotos } from './common/ImageOperations';
  import Play from '@lucide/svelte/icons/play';

  let {
    onStartSlideshow,
    canStartSlideshow = false,
    photoCount = 0,
    pickedCount = 0,
  }: {
    onStartSlideshow?: () => void;
    canStartSlideshow?: boolean;
    photoCount?: number;
    pickedCount?: number;
  } = $props();

  const filterOptions: { value: CullFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'picked', label: 'Picked' },
    { value: 'rejected', label: 'Rejected' },
    { value: 'unflagged', label: 'Unflagged' },
  ];

  const sortOptions: { value: SortOption; label: string }[] = [
    { value: 'name', label: 'Name' },
    { value: 'date', label: 'Date Taken' },
    { value: 'size', label: 'File Size' },
  ];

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
  data-tauri-drag-region
  class="sticky top-0 z-20 flex h-9 flex-nowrap items-center justify-between gap-2 border-b bg-card px-2.5 lg:px-3"
>
  <!-- Left: sidebar toggle + breadcrumbs -->
  <div class="flex min-w-0 flex-1 items-center gap-1.5">
    <Sidebar.Trigger class="shrink-0" />
    <div class="min-w-0 flex-1 overflow-hidden [&>nav]:px-0 [&>nav]:py-0">
      <Breadcrumbs />
    </div>
    {#if photoCount > 0}
      <span
        class="hidden shrink-0 text-[11px] tabular-nums text-muted-foreground lg:inline"
        title="Picked in this folder"
      >
        {pickedCount} picked / {photoCount}
      </span>
    {/if}
  </div>

  <!-- Center/left: cull filter + Advance -->
  <div class="flex shrink-0 items-center gap-1.5">
    <div
      class="flex h-7 items-center rounded-md border bg-background p-0.5"
      role="group"
      aria-label="Cull filter"
    >
      {#each filterOptions as option (option.value)}
        <button
          type="button"
          class={`h-full whitespace-nowrap rounded px-2 text-[11px] font-medium transition-colors ${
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
      class={`h-7 shrink-0 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition-colors ${
        $autoAdvance
          ? 'border-primary/30 bg-primary/10 text-primary'
          : 'bg-background text-muted-foreground hover:text-foreground'
      }`}
      aria-pressed={$autoAdvance}
      title="After P, X, or U, move to the next photo"
      onclick={() => autoAdvance.set(!$autoAdvance)}
    >
      Advance
    </button>
  </div>

  <!-- Right: Open Folder, View options (slideshow lives in View options) -->
  <div class="flex shrink-0 items-center gap-1.5">
    <Button
      onclick={() => loadPhotos()}
      variant="outline"
      size="sm"
      class="h-7 shrink-0 gap-1.5 bg-background px-2 text-[11px] font-medium"
      title="Open Folder (O)"
    >
      <FolderOpen size={14} />
      <span class="whitespace-nowrap">Open Folder</span>
    </Button>

    <div class="relative shrink-0" bind:this={viewOptionsRef}>
      <Button
        variant={showViewOptions ? 'secondary' : 'outline'}
        size="icon"
        class="h-7 w-7 shrink-0 bg-background px-0"
        aria-label="View options"
        aria-expanded={showViewOptions}
        aria-haspopup="true"
        title="View options"
        onclick={() => (showViewOptions = !showViewOptions)}
      >
        <MoreHorizontal size={16} />
      </Button>

      {#if showViewOptions}
        <div
          class="absolute right-0 top-full z-30 mt-1.5 w-[280px] space-y-3 rounded-md border bg-background p-3 shadow-md"
          role="region"
          aria-label="View options"
        >
          {#if canStartSlideshow}
            <button
              type="button"
              class="flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-xs font-medium transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#c4a574]"
              onclick={() => {
                showViewOptions = false;
                onStartSlideshow?.();
              }}
              aria-label="Start slideshow (S)"
              title="Start slideshow (S)"
            >
              <Play size={13} class="fill-current" />
              <span class="flex-1 text-left">Start slideshow</span>
              <span class="text-[11px] tabular-nums text-muted-foreground"
                >S</span
              >
            </button>
          {/if}

          <div class="space-y-1.5">
            <Label for="view-options-search" class="text-xs font-medium"
              >Search</Label
            >
            <div class="relative">
              <Search
                class="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
              />
              <Input
                id="view-options-search"
                type="search"
                placeholder="Search files..."
                class="h-8 w-full bg-background pl-9"
                value={$searchQuery}
                oninput={handleSearchInput}
              />
            </div>
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs font-medium">Sort</Label>
            <div class="flex items-center gap-2">
              <Select.Root
                type="single"
                value={$sortBy}
                onValueChange={(v) => {
                  if (v) sortBy.set(v as SortOption);
                }}
              >
                <Select.Trigger
                  class="h-8 flex-1 bg-background"
                  aria-label="Sort by"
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
                class="h-8 w-8 shrink-0 bg-background"
                onclick={toggleSortOrder}
                aria-label={`Sort ${$sortOrder === 'asc' ? 'Ascending' : 'Descending'}`}
                title={$sortOrder === 'asc' ? 'Ascending' : 'Descending'}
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
            <Label class="text-xs font-medium">Frame</Label>
            <div
              class="flex h-8 items-center rounded-md border bg-muted/40 p-0.5"
              role="group"
              aria-label="Thumbnail framing"
            >
              <button
                type="button"
                class={`h-full flex-1 rounded px-2.5 text-xs font-medium transition-colors ${
                  $gridFit === 'fill'
                    ? 'shadow-xs bg-background text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                aria-pressed={$gridFit === 'fill'}
                onclick={() => gridFit.set('fill')}
                title="Crop thumbnails to fill the square"
              >
                Fill
              </button>
              <button
                type="button"
                class={`h-full flex-1 rounded px-2.5 text-xs font-medium transition-colors ${
                  $gridFit === 'fit'
                    ? 'shadow-xs bg-background text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                aria-pressed={$gridFit === 'fit'}
                onclick={() => gridFit.set('fit')}
                title="Show the whole photo"
              >
                Fit
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <Label class="text-xs font-medium">Thumbnail Size</Label>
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

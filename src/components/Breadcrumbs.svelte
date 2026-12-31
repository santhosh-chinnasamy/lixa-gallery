<script lang="ts">
  import { currentFolder, folderTree } from '../stores/galleryStore';
  import { loadSubfolder } from './common/ImageOperations';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import House from '@lucide/svelte/icons/house';
  import { buildBreadcrumbs } from '../lib/pathMatch';

  // Calculate crumbs based on currentFolder and folderTree
  let crumbs = $derived.by(() => {
    if (!$currentFolder || !$folderTree) return [];

    return buildBreadcrumbs($currentFolder, $folderTree.path, $folderTree.name);
  });

  function handleCrumbClick(path: string) {
    loadSubfolder(path);
  }
</script>

<nav
  class="scrollbar-hide flex items-center gap-1 overflow-x-auto whitespace-nowrap px-4 py-2 text-sm text-muted-foreground"
>
  <button
    onclick={() => handleCrumbClick($folderTree?.path || '')}
    class="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md p-1 transition-colors hover:text-foreground max-md:min-h-9 max-md:min-w-9"
    title="Root"
  >
    <House size={16} />
  </button>

  {#each crumbs as crumb, i}
    <ChevronRight size={14} class="shrink-0 text-muted-foreground/40" />
    <button
      onclick={() => handleCrumbClick(crumb.path)}
      class={`inline-flex min-h-8 min-w-8 items-center justify-center rounded-md px-1.5 py-1 transition-colors hover:bg-accent hover:text-accent-foreground max-md:min-h-9 max-md:min-w-9 ${i === crumbs.length - 1 ? 'pointer-events-none font-medium text-foreground' : ''}`}
    >
      {crumb.name}
    </button>
  {/each}
</nav>

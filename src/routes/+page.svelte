<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import LandingPage from '../components/LandingPage.svelte';
  import Gallery from '../components/Gallery.svelte';
  import SessionStatusBar from '../components/SessionStatusBar.svelte';
  import { loadPath, loadPhotos } from '../components/common/ImageOperations';
  import SourceUnavailableBanner from '../components/SourceUnavailableBanner.svelte';
  import KeyboardShortcuts from '../components/common/KeyboardShortcuts.svelte';
  import FolderExplorer from '../components/FolderExplorer.svelte';
  import Breadcrumbs from '../components/Breadcrumbs.svelte';
  import { isLoading, photos, currentFolder } from '../stores/galleryStore';
  import {
    clearSourceUnavailable,
    sourceStatus,
  } from '../stores/sourceStatusStore';
  import { t } from '$lib/i18n';

  const keyboardActions = {
    o: loadPhotos,
  };
</script>

<KeyboardShortcuts actions={keyboardActions} />

{#if $isLoading && $currentFolder === null}
  <div class="flex h-full items-center justify-center">
    <div class="flex items-center gap-2.5">
      <div
        class="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent"
      ></div>
      <p class="text-sm text-muted-foreground">{t('home.loadingFolder')}</p>
    </div>
  </div>
{:else}
  <!-- One flex-col shell so the banner also renders on Home: clicking a
       disconnected recent folder sets $sourceStatus while $currentFolder is
       still null, and the banner must be visible above <LandingPage />. -->
  <div class="flex h-full flex-col overflow-hidden bg-background">
    {#if $sourceStatus}
      <SourceUnavailableBanner
        onRetry={() => {
          if ($sourceStatus) void loadPath($sourceStatus.path, true, true);
        }}
        onDismiss={clearSourceUnavailable}
      />
    {/if}
    {#if $currentFolder === null}
      <div class="min-h-0 flex-1">
        <LandingPage />
      </div>
    {:else}
      <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <main class="relative flex-grow overflow-y-auto bg-muted/20 p-0">
          {#if $isLoading}
            <div
              class="absolute inset-0 z-20 flex items-start justify-center bg-background/60 pt-12"
            >
              <div
                class="flex items-center gap-3 rounded-full border bg-background/90 px-4 py-2 shadow-lg"
              >
                <div
                  class="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent"
                ></div>
                <span class="text-xs font-medium">Scanning Items...</span>
              </div>
            </div>
          {/if}
          <Gallery photos={$photos} />
        </main>
        <SessionStatusBar />
      </div>
    {/if}
  </div>
{/if}

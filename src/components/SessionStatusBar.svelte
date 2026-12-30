<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    photos,
    cullFlags,
    currentFolder,
    autoAdvance,
  } from '../stores/galleryStore';
  import { t, tp } from '$lib/i18n';

  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const total = $derived($photos.length);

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

  onDestroy(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });
</script>

<div
  class="flex h-6 shrink-0 items-center justify-between gap-4 border-t bg-background px-3 text-[11px] tabular-nums text-muted-foreground"
>
  <button
    type="button"
    class="flex min-w-0 items-center gap-2 text-left transition-colors hover:text-foreground"
    title={$currentFolder ?? undefined}
    aria-label={copied ? t('statusBar.copied') : t('statusBar.copyFolderPath')}
    onclick={handleCopyPath}
  >
    {#if copied}
      <span class="shrink-0">{t('statusBar.copied')}</span>
    {:else}
      <span class="truncate">{$currentFolder ?? ''}</span>
    {/if}
  </button>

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
      · {tp(unreadable, 'unreadableCount.one', 'unreadableCount.other')}{/if} · {t(
      'statusBar.advance',
    )}
    {$autoAdvance ? t('statusBar.on') : t('statusBar.off')}
  </span>
</div>

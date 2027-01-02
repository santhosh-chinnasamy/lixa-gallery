<script lang="ts">
  import * as Card from '$lib/components/ui/card';
  import { UNSUPPORTED_FORMAT_MESSAGE } from '$lib/imageSource';
  import { ensureThumbnailPath } from '$lib/ensureThumbQueue';
  import { gridThumbUrl } from '$lib/gridThumbUrl';
  import {
    hasMediaServer,
    mediaUrl,
    pageIsHttpOrigin,
  } from '$lib/protocolImage';
  import { cullFlags, gridFit } from '../stores/galleryStore';
  import { openPhotoContextMenu } from '../stores/contextMenuStore';
  import { labelSwatchClass, photoMarks } from '../stores/photoMarksStore';
  import Filename from './Filename.svelte';
  import Flag from '@lucide/svelte/icons/flag';
  import Star from '@lucide/svelte/icons/star';
  import ImageOff from '@lucide/svelte/icons/image-off';
  import X from '@lucide/svelte/icons/x';
  import Layers from '@lucide/svelte/icons/layers';
  import Copy from '@lucide/svelte/icons/copy';
  import Shield from '@lucide/svelte/icons/shield';
  import { compactStackProgress } from '$lib/compareModel';
  import type { PhotoMetadata } from '../types/photo';
  import type { CullFlag } from '../lib/cull';
  import { t } from '$lib/i18n';

  let {
    photo,
    tabindex = 0,
    isActive = false,
    galleryIndex = 0,
    handleImageClick,
    isVisible = true,
    stackSize = 1,
    stackKind = undefined,
    stackExpanded = false,
    stackPosition = 1,
    stackPickedCount = 0,
    stackRejectedCount = 0,
    onToggleStack = undefined,
    contextSource = 'grid',
  }: {
    photo: PhotoMetadata;
    tabindex?: number;
    isActive?: boolean;
    galleryIndex?: number;
    handleImageClick: (photo: PhotoMetadata) => void;
    isVisible?: boolean;
    stackSize?: number;
    stackKind?: 'burst' | 'bracket' | 'duplicate' | undefined;
    stackExpanded?: boolean;
    stackPosition?: number;
    stackPickedCount?: number;
    stackRejectedCount?: number;
    onToggleStack?: (() => void) | undefined;
    contextSource?: 'grid' | 'picks';
  } = $props();

  let flag = $derived<CullFlag>($cullFlags.get(photo.path) ?? 'unflagged');
  let marks = $derived($photoMarks.get(photo.path));
  let isPicked = $derived(flag === 'picked');
  let isRejected = $derived(flag === 'rejected');
  let fileName = $derived(photo.metadata.name);
  let showWholeFrame = $derived($gridFit === 'fit');
  let unreadableReason = $derived(photo.unreadable_reason?.trim() || null);
  const progressText = $derived(
    compactStackProgress(stackPickedCount, stackRejectedCount),
  );
  const stackProgressAria = $derived(
    stackSize > 1
      ? t('grouping.progressAria', {
          picked: stackPickedCount,
          rejected: stackRejectedCount,
          unflagged: Math.max(
            0,
            stackSize - stackPickedCount - stackRejectedCount,
          ),
        })
      : null,
  );
  const collapsedStackTitle = $derived.by(() => {
    if (stackKind === 'bracket') {
      return progressText
        ? `${t('grouping.bracketProtected')} · ${progressText}`
        : t('grouping.bracketProtected');
    }
    if (stackKind === 'duplicate') {
      return progressText
        ? `${t('grouping.duplicateTitle', { count: stackSize })} · ${progressText}`
        : t('grouping.duplicateTitle', { count: stackSize });
    }
    return progressText
      ? `${t('grouping.expandStack', { count: stackSize })} · ${progressText}`
      : t('grouping.expandStack', { count: stackSize });
  });
  const collapsedStackAriaLabel = $derived.by(() => {
    const base =
      stackKind === 'duplicate'
        ? t('grouping.duplicateTitle', { count: stackSize })
        : stackKind === 'bracket'
          ? t('grouping.bracketProtected')
          : t('grouping.expandStack', { count: stackSize });
    return progressText && stackProgressAria
      ? `${base}, ${stackProgressAria}`
      : base;
  });
  const expandedStackAriaLabel = $derived.by(() => {
    const base = t('grouping.collapseStack');
    return progressText && stackProgressAria
      ? `${base}, ${stackProgressAria}`
      : base;
  });

  // Sync URL from disk path. Override only after a one-shot ensure.
  // Under http, never fall through to protocol URLs (gridThumbUrl returns null).
  let ensuredSrc = $state<string | null>(null);
  let ensureAttempted = $state(false);
  let ensureForPath = $state<string | null>(null);
  let imageLoaded = $state(false);
  let imageError = $state(false);
  let lastPaintSrc = $state<string | null>(null);

  let imageSrc = $derived(ensuredSrc ?? gridThumbUrl(photo));
  let useLegacyHttpThumb = $derived(pageIsHttpOrigin() && !hasMediaServer());
  // Http + no disk webp yet: stay on Loading until ensure finishes (or errors).
  let awaitingHttpThumb = $derived(
    useLegacyHttpThumb && imageSrc === null && !imageError,
  );

  function applyEnsuredThumb(thumbPath: string) {
    if (!thumbPath || !/\.webp$/i.test(thumbPath)) {
      imageError = true;
      imageLoaded = false;
      return;
    }
    ensuredSrc = mediaUrl({ kind: 'thumb', path: thumbPath });
  }

  // Reset paint state only when the URL identity changes. Replacing the photo
  // object (same path + same thumb URL) must not clear imageLoaded — browsers
  // often skip onload for a cached src, which left cards stuck on Loading.
  $effect(() => {
    const src = imageSrc;
    if (src === lastPaintSrc) return;
    lastPaintSrc = src;
    imageLoaded = false;
    imageError = false;
  });

  $effect(() => {
    const path = photo.path;
    void photo.thumbnail_path;
    if (unreadableReason) return;

    if (ensureForPath !== path) {
      ensureForPath = path;
      ensureAttempted = false;
      ensuredSrc = null;
    }

    if (!useLegacyHttpThumb) return;
    if (gridThumbUrl(photo) !== null) return;
    if (ensureAttempted) return;

    let cancelled = false;
    ensureAttempted = true;
    void ensureThumbnailPath(path)
      .then((thumbPath) => {
        if (cancelled) return;
        applyEnsuredThumb(thumbPath);
      })
      .catch(() => {
        if (!cancelled) {
          imageError = true;
          imageLoaded = false;
        }
      });

    return () => {
      cancelled = true;
    };
  });

  // WebKitGTK synthesizes a trailing click with button=0 and buttons=2 after
  // a right-click contextmenu event; ignore it so opening the menu never
  // opens the viewer underneath.
  let suppressClickAfterContextMenu = false;

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button === 0) suppressClickAfterContextMenu = false;
  };

  const handleClick = (event: MouseEvent) => {
    if (
      event.button !== 0 ||
      (event.buttons & 2) !== 0 ||
      suppressClickAfterContextMenu
    ) {
      suppressClickAfterContextMenu = false;
      return;
    }
    handleImageClick(photo);
  };

  function handleContextMenu(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    suppressClickAfterContextMenu = true;
    openPhotoContextMenu({
      x: event.clientX,
      y: event.clientY,
      photo,
      source: contextSource,
      triggerEl: event.currentTarget as HTMLElement,
    });
  }

  const onBadgeClick = (event?: Event) => {
    if (event) event.stopPropagation();
    cullFlags.apply(photo.path, flag === 'rejected' ? 'unflag' : 'pick');
  };

  function handleImageLoad() {
    imageLoaded = true;
    imageError = false;
  }

  function handleImageError() {
    // Stale DB path. Rematerialize once — never invoke→blob on the grid.
    if (!ensureAttempted && useLegacyHttpThumb) {
      ensureAttempted = true;
      void ensureThumbnailPath(photo.path)
        .then(applyEnsuredThumb)
        .catch(() => {
          imageError = true;
          imageLoaded = false;
        });
      return;
    }
    imageError = true;
    imageLoaded = false;
  }
</script>

<Card.Root
  class={`group relative cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:[box-shadow:var(--focus-ring)] ${
    isActive
      ? 'border-transparent ring-2 ring-primary ring-offset-2 ring-offset-background'
      : stackSize > 1 && !stackExpanded
        ? 'ring-1 ring-border hover:border-foreground/30'
        : 'hover:border-foreground/30'
  }`}
  {tabindex}
  data-gallery-index={galleryIndex}
  role="gridcell"
  aria-selected={isActive}
  aria-label={fileName}
  onpointerdown={handlePointerDown}
  onclick={handleClick}
  oncontextmenu={handleContextMenu}
>
  <Card.Content class="relative overflow-hidden rounded-[11px] p-0">
    <div
      class={`relative aspect-[1/1] h-auto w-full overflow-hidden ${
        showWholeFrame ? 'bg-[var(--lx-bg-well)]' : 'bg-muted'
      }`}
    >
      {#if unreadableReason}
        <div
          class="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-muted p-3 text-center text-muted-foreground"
          title={unreadableReason}
        >
          <ImageOff size={20} aria-hidden="true" />
          <div class="text-xs font-medium">{t('grid.unreadable')}</div>
          <div class="max-w-full truncate text-[11px]">{fileName}</div>
        </div>
      {:else if awaitingHttpThumb}
        <div
          class="flex h-full w-full animate-pulse items-center justify-center bg-muted"
        >
          <div class="text-sm text-muted-foreground">Loading...</div>
        </div>
      {:else if imageSrc === null && imageError}
        <div class="flex h-full w-full items-center justify-center bg-muted">
          <div class="p-2 text-center text-xs text-muted-foreground">
            <div>Failed to load</div>
            <div class="max-w-full truncate px-2">{fileName}</div>
          </div>
        </div>
      {:else if imageSrc === null}
        <div
          class="flex h-full w-full items-center justify-center bg-muted px-3 text-center"
        >
          <div class="text-xs text-muted-foreground">
            <div>{UNSUPPORTED_FORMAT_MESSAGE}</div>
            <div class="mt-1 max-w-full truncate">{fileName}</div>
          </div>
        </div>
      {:else}
        {#if !imageLoaded && !imageError}
          <div
            class="flex h-full w-full animate-pulse items-center justify-center bg-muted"
          >
            <div class="text-sm text-muted-foreground">Loading...</div>
          </div>
        {/if}

        {#if imageError}
          <div class="flex h-full w-full items-center justify-center bg-muted">
            <div class="p-2 text-center text-xs text-muted-foreground">
              <div>Failed to load</div>
              <div class="max-w-full truncate px-2">{fileName}</div>
            </div>
          </div>
        {/if}

        <img
          src={imageSrc}
          alt={fileName}
          loading={isVisible ? 'eager' : 'lazy'}
          decoding="async"
          class={`h-full w-full transition-opacity duration-150 ${
            showWholeFrame ? 'object-contain' : 'object-cover'
          } ${imageLoaded ? 'opacity-100' : 'opacity-0'}`}
          onload={handleImageLoad}
          onerror={handleImageError}
        />
        {#if isRejected}
          <div
            class="pointer-events-none absolute inset-0 bg-background/55"
          ></div>
        {/if}
      {/if}
    </div>

    {#if stackSize > 1 && !stackExpanded}
      <button
        type="button"
        class="absolute left-2 top-2 flex items-center gap-1 rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
        onclick={(event) => {
          event.stopPropagation();
          onToggleStack?.();
        }}
        title={collapsedStackTitle}
        aria-label={collapsedStackAriaLabel}
      >
        {#if stackKind === 'bracket'}
          <Shield size={12} aria-hidden="true" />
          <span class="tabular-nums"
            >{t('grouping.bracketBadge', {
              count: stackSize,
            })}{#if progressText}
              · {progressText}{/if}</span
          >
        {:else if stackKind === 'duplicate'}
          <Copy size={12} aria-hidden="true" />
          <span class="tabular-nums"
            >{stackSize}{#if progressText}
              · {progressText}{/if}</span
          >
        {:else}
          <Layers size={12} aria-hidden="true" />
          <span class="tabular-nums"
            >{stackSize}{#if progressText}
              · {progressText}{/if}</span
          >
        {/if}
      </button>
    {:else if stackSize > 1 && stackExpanded}
      <button
        type="button"
        class="absolute left-2 top-2 flex items-center gap-1 rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white backdrop-blur-sm transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)]"
        onclick={(event) => {
          event.stopPropagation();
          onToggleStack?.();
        }}
        title={t('grouping.stackPosition', {
          position: stackPosition,
          total: stackSize,
        })}
        aria-label={expandedStackAriaLabel}
      >
        {stackPosition}/{stackSize}{#if progressText}
          · {progressText}{/if}
      </button>
    {/if}

    <button
      class={`absolute right-2 top-2 rounded-full p-2 shadow-md transition-opacity duration-150 ${
        isPicked
          ? 'bg-[var(--lx-pick)] text-[var(--lx-pick-fg)] hover:bg-[var(--lx-pick)] hover:text-[var(--lx-pick-fg)]'
          : isRejected
            ? 'bg-background/95 text-foreground'
            : 'bg-background/90 text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100'
      }`}
      onclick={onBadgeClick}
      aria-label={isPicked
        ? 'Unflag pick'
        : isRejected
          ? 'Unflag reject'
          : 'Pick'}
      aria-pressed={isPicked}
    >
      {#if isRejected && !isPicked}
        <X size={16} />
      {:else}
        <Flag size={16} class={isPicked ? 'fill-current' : ''} />
      {/if}
    </button>

    {#if (marks?.rating ?? 0) > 0 || marks?.label}
      <div
        class="pointer-events-none absolute bottom-2 left-2 flex items-center gap-1 rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm"
      >
        {#if marks?.label}
          <span
            class={`h-2 w-2 rounded-full ${labelSwatchClass(marks.label)}`}
            aria-hidden="true"
          ></span>
        {/if}
        {#if (marks?.rating ?? 0) > 0}
          <Star size={10} class="fill-current" aria-hidden="true" />
          <span class="tabular-nums">{marks?.rating}</span>
        {/if}
      </div>
    {/if}

    <div
      class="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent p-3 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus:opacity-100"
    >
      <Filename name={fileName} />
    </div>
  </Card.Content>
</Card.Root>

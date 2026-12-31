<script lang="ts">
  import { onDestroy } from 'svelte';
  import { LineChart } from 'echarts/charts';
  import { GridComponent, TooltipComponent } from 'echarts/components';
  import * as echarts from 'echarts/core';
  import { CanvasRenderer } from 'echarts/renderers';
  import { buildHistogramOption, formatClipPct } from '$lib/histogram';
  import { t } from '$lib/i18n';
  import type { HistogramData } from '../types/photo';

  echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

  let {
    histogramData = null,
    histogramLoading = false,
    histogramError = null,
    showClipping = false,
    onToggleClipping = undefined,
  }: {
    histogramData?: HistogramData | null;
    histogramLoading?: boolean;
    histogramError?: string | null;
    showClipping?: boolean;
    onToggleClipping?: (() => void) | undefined;
  } = $props();

  let chartEl: HTMLDivElement | null = $state(null);
  let chart: ReturnType<typeof echarts.init> | null = null;

  const hasHistogram = $derived(
    histogramData !== null && histogramData.sample_count > 0,
  );
  const lowClip = $derived(formatClipPct(histogramData?.low_clip_pct ?? 0));
  const highClip = $derived(formatClipPct(histogramData?.high_clip_pct ?? 0));

  $effect(() => {
    if (!chartEl || !hasHistogram || !histogramData) return;
    const el = chartEl;
    const data = histogramData;
    if (!chart || chart.getDom() !== el) {
      chart?.dispose();
      chart = echarts.init(el, undefined, { renderer: 'canvas' });
    }
    chart.setOption(buildHistogramOption(data), true);
  });

  $effect(() => {
    if (!chartEl) return;
    const el = chartEl;
    const observer = new ResizeObserver(() => {
      if (chart && chart.getDom() === el) chart.resize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  onDestroy(() => {
    chart?.dispose();
    chart = null;
  });
</script>

<section class="histogram-panel space-y-2" aria-label={t('viewer.histogram')}>
  <div class="flex items-center justify-between gap-2">
    <p
      class="text-xs font-medium uppercase tracking-wider text-[var(--lx-fg-muted)]"
    >
      {t('viewer.histogram')}
    </p>
    {#if onToggleClipping}
      <button
        type="button"
        class={`inline-flex h-6 shrink-0 items-center rounded-sm px-1.5 text-[11px] font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--lx-accent)] ${
          showClipping
            ? 'bg-accent text-[var(--lx-fg)]'
            : 'text-[var(--lx-fg-muted)]'
        }`}
        aria-pressed={showClipping}
        aria-label={t('viewer.clipping')}
        title={t('viewer.clipping')}
        onclick={onToggleClipping}
      >
        {t('viewer.clipping')}
      </button>
    {/if}
  </div>

  {#if histogramLoading}
    <div
      class="flex h-24 w-full animate-pulse items-center justify-center rounded-sm bg-[var(--lx-bg-elevated)]"
    >
      <span class="text-xs text-[var(--lx-fg-muted)]">
        {t('viewer.histogramLoading')}
      </span>
    </div>
  {:else if histogramError}
    <p class="text-xs text-[var(--lx-fg-muted)]">{histogramError}</p>
  {:else if !hasHistogram}
    <p class="text-xs text-[var(--lx-fg-muted)]">
      {t('viewer.histogramUnavailable')}
    </p>
  {:else}
    <div
      bind:this={chartEl}
      class="h-24 w-full rounded-sm bg-[var(--lx-bg-well)]"
      role="img"
      aria-label={t('viewer.histogram')}
    ></div>
  {/if}

  <dl class="grid grid-cols-2 gap-2 text-xs">
    <div>
      <dt class="text-[var(--lx-fg-muted)]">{t('viewer.clippingShadows')}</dt>
      <dd class="tabular-nums text-[var(--lx-fg)]">{lowClip}</dd>
    </div>
    <div>
      <dt class="text-[var(--lx-fg-muted)]">
        {t('viewer.clippingHighlights')}
      </dt>
      <dd class="tabular-nums text-[var(--lx-fg)]">{highClip}</dd>
    </div>
  </dl>
</section>

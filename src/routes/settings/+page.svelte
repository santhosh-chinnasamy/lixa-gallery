<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { get } from 'svelte/store';
  import { Button } from '$lib/components/ui/button';
  import { Switch } from '$lib/components/ui/switch';
  import { errorText } from '$lib/errorText';
  import {
    openLogsFolder,
    getLogDirectory,
    getDiagnosticReport,
    info,
    reportError,
  } from '$lib/logger';
  import {
    autoAdvance,
    currentFolder,
    loadingMode,
    type LoadingMode,
  } from '../../stores/galleryStore';
  import { photoMarks } from '../../stores/photoMarksStore';
  import {
    formatXmpExportSummary,
    formatXmpImportSummary,
    xmpEnabled,
    xmpNaming,
    type SidecarNaming,
    type XmpExportReport,
    type XmpImportReport,
  } from '../../stores/xmpStore';
  import {
    themeIsDark,
    themePreference,
    type ThemePreference,
  } from '../../stores/themeStore';
  import ShortcutSection from '../../components/ShortcutSection.svelte';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import CopyIcon from '@lucide/svelte/icons/copy';
  import CheckIcon from '@lucide/svelte/icons/check';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import InfoIcon from '@lucide/svelte/icons/info';
  import ZapIcon from '@lucide/svelte/icons/zap';
  import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
  import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
  import KeyboardIcon from '@lucide/svelte/icons/keyboard';
  import EyeIcon from '@lucide/svelte/icons/eye';
  import CompassIcon from '@lucide/svelte/icons/compass';
  import PlayIcon from '@lucide/svelte/icons/play';
  import SunIcon from '@lucide/svelte/icons/sun';
  import MoonIcon from '@lucide/svelte/icons/moon';
  import MonitorIcon from '@lucide/svelte/icons/monitor';
  import GithubIcon from '@lucide/svelte/icons/github';
  import pkg from '../../../package.json';
  import { t } from '$lib/i18n';

  type SettingsSection =
    | 'appearance'
    | 'culling'
    | 'loading'
    | 'shortcuts'
    | 'about';

  const sections: {
    id: SettingsSection;
    label: string;
    icon: typeof SunIcon;
  }[] = [
    {
      id: 'appearance',
      label: t('settings.sectionAppearance'),
      icon: SunIcon,
    },
    {
      id: 'culling',
      label: t('settings.sectionCulling'),
      icon: SlidersHorizontalIcon,
    },
    {
      id: 'loading',
      label: t('settings.sectionLoading'),
      icon: ZapIcon,
    },
    {
      id: 'shortcuts',
      label: t('settings.sectionShortcuts'),
      icon: KeyboardIcon,
    },
    {
      id: 'about',
      label: t('settings.sectionAbout'),
      icon: InfoIcon,
    },
  ];

  let activeSection = $state<SettingsSection>('appearance');
  let logDirPath = $state<string>('');
  let isCopied = $state(false);
  let statusMessage = $state<string>('');
  let includeFilePaths = $state(false);
  let isCopyingDiagnostic = $state(false);
  let diagnosticStatus = $state<string>('');
  let xmpBusy = $state(false);
  let xmpStatus = $state<string>('');

  $effect(() => {
    getLogDirectory()
      .then((path) => {
        logDirPath = path;
      })
      .catch((err) => {
        logDirPath = 'Unable to determine log path';
      });
  });

  async function handleOpenLogs() {
    try {
      statusMessage = 'Opening logs folder...';
      const opened = await openLogsFolder();
      statusMessage = `Opened: ${opened}`;
      setTimeout(() => {
        statusMessage = '';
      }, 4000);
    } catch (err) {
      statusMessage = `Failed to open logs: ${err}`;
      setTimeout(() => {
        statusMessage = '';
      }, 5000);
    }
  }

  async function handleCopyLogPath() {
    if (!logDirPath) return;
    try {
      await navigator.clipboard.writeText(logDirPath);
      isCopied = true;
      setTimeout(() => {
        isCopied = false;
      }, 2500);
    } catch (err) {
      statusMessage = 'Failed to copy to clipboard';
    }
  }

  async function handleCopyDiagnosticReport() {
    isCopyingDiagnostic = true;
    diagnosticStatus = 'Building diagnostic report...';
    try {
      const report = await getDiagnosticReport(includeFilePaths);
      await navigator.clipboard.writeText(report);
      diagnosticStatus = includeFilePaths
        ? 'Diagnostic report copied (includes file paths).'
        : 'Diagnostic report copied — file paths were redacted.';
    } catch (err) {
      diagnosticStatus = `Failed to copy diagnostic report: ${err}`;
    } finally {
      isCopyingDiagnostic = false;
      setTimeout(() => {
        diagnosticStatus = '';
      }, 6000);
    }
  }

  function handleModeChange(mode: LoadingMode) {
    loadingMode.set(mode);
    info(`[Settings] Scanning mode changed to: ${mode}`);
  }

  const themeOptions: {
    value: ThemePreference;
    label: string;
    description: string;
    icon: typeof SunIcon;
  }[] = [
    {
      value: 'light',
      label: 'Light',
      description: 'Bright surfaces for a lit room.',
      icon: SunIcon,
    },
    {
      value: 'dark',
      label: 'Dark',
      description: 'Neutral grey for judging photos.',
      icon: MoonIcon,
    },
    {
      value: 'system',
      label: 'System',
      description: 'Follow this computer, and change with it.',
      icon: MonitorIcon,
    },
  ];

  const xmpNamingOptions: {
    value: SidecarNaming;
    label: string;
    example: string;
  }[] = [
    {
      value: 'lightroom',
      label: t('settings.xmpNamingLightroom'),
      example: t('settings.xmpNamingLightroomExample'),
    },
    {
      value: 'darktable',
      label: t('settings.xmpNamingDarktable'),
      example: t('settings.xmpNamingDarktableExample'),
    },
  ];

  async function handleExportFolderXmp() {
    const folder = get(currentFolder);
    if (!folder || xmpBusy) return;
    xmpBusy = true;
    xmpStatus = t('settings.xmpExportRunning');
    try {
      const report = await invoke<XmpExportReport>('export_folder_xmp', {
        folder,
        naming: get(xmpNaming),
      });
      xmpStatus = formatXmpExportSummary(report);
    } catch (error) {
      const message = `${t('settings.xmpExportFailed')} ${errorText(error)}`;
      reportError(message);
      xmpStatus = message;
    } finally {
      xmpBusy = false;
    }
  }

  async function handleImportFolderXmp() {
    const folder = get(currentFolder);
    if (!folder || xmpBusy) return;
    xmpBusy = true;
    xmpStatus = t('settings.xmpImportRunning');
    try {
      const report = await invoke<XmpImportReport>('import_folder_xmp', {
        folder,
        naming: get(xmpNaming),
      });
      xmpStatus = formatXmpImportSummary(report);
      if (report.updated > 0) {
        await photoMarks.refresh();
      }
    } catch (error) {
      const message = `${t('settings.xmpImportFailed')} ${errorText(error)}`;
      reportError(message);
      xmpStatus = message;
    } finally {
      xmpBusy = false;
    }
  }
</script>

<div class="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
  <!-- Desktop left rail -->
  <aside
    class="flex w-44 shrink-0 flex-col border-r bg-sidebar p-2 lg:w-48"
    aria-label={t('settings.sectionsLabel')}
  >
    <div class="flex min-h-10 items-center gap-2 px-3 py-2">
      <h1
        class="text-base font-semibold tracking-tight text-sidebar-foreground"
      >
        {t('settings.title')}
      </h1>
      <div
        class="min-w-0 flex-1 self-stretch"
        data-tauri-drag-region
        aria-hidden="true"
      ></div>
    </div>
    <nav class="mt-1 flex flex-col gap-0.5">
      {#each sections as section (section.id)}
        <button
          type="button"
          onclick={() => (activeSection = section.id)}
          class={`flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors ${
            activeSection === section.id
              ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
              : 'hover:bg-sidebar-accent/60 text-muted-foreground hover:text-sidebar-foreground'
          }`}
          aria-current={activeSection === section.id ? 'page' : undefined}
        >
          <section.icon size={16} class="shrink-0" />
          <span>{section.label}</span>
        </button>
      {/each}
    </nav>
  </aside>

  <!-- Content pane -->
  <div class="min-h-0 flex-1 overflow-y-auto">
    <div class="mx-auto max-w-2xl px-6 py-6 lg:px-8">
      {#if activeSection === 'appearance'}
        <section aria-labelledby="settings-appearance-title" class="space-y-5">
          <div>
            <h2
              id="settings-appearance-title"
              class="text-lg font-semibold tracking-tight text-foreground"
            >
              {t('settings.sectionAppearance')}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              The interface starts by following the operating system. A manual
              choice is saved on this device.
            </p>
          </div>

          <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {#each themeOptions as option (option.value)}
              <button
                type="button"
                onclick={() => themePreference.set(option.value)}
                class={`flex flex-col items-start rounded-md border p-3 text-left transition-colors ${
                  $themePreference === option.value
                    ? 'border-primary bg-primary/5 ring-2 ring-primary/20'
                    : 'bg-card hover:bg-accent'
                }`}
                aria-pressed={$themePreference === option.value}
              >
                <div class="flex w-full items-center justify-between gap-2">
                  <span
                    class="flex items-center gap-2 text-sm font-semibold text-foreground"
                  >
                    <option.icon class="h-4 w-4 text-muted-foreground" />
                    {option.label}
                  </span>
                  {#if $themePreference === option.value}
                    <span
                      class="rounded-full bg-primary/20 px-2 py-0.5 text-xs font-medium text-primary"
                      >{t('common.active')}</span
                    >
                  {/if}
                </div>
                <p class="mt-2 text-xs text-muted-foreground">
                  {option.description}
                </p>
              </button>
            {/each}
          </div>
          {#if $themePreference === 'system'}
            <p class="text-xs text-muted-foreground">
              The system appearance is currently {$themeIsDark
                ? 'dark'
                : 'light'}.
            </p>
          {/if}
        </section>
      {:else if activeSection === 'culling'}
        <section aria-labelledby="settings-culling-title" class="space-y-5">
          <div>
            <h2
              id="settings-culling-title"
              class="text-lg font-semibold tracking-tight text-foreground"
            >
              {t('settings.sectionCulling')}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              After you pick, reject, or unflag from the keyboard, move to the
              next photo.
            </p>
          </div>

          <div
            class="flex items-center justify-between gap-4 rounded-md border bg-card p-4"
          >
            <div>
              <div class="text-sm font-medium text-foreground">
                Auto-advance
              </div>
              <p class="mt-0.5 text-xs text-muted-foreground">
                A full pass with P, X, and U. Turn it off to stay on the frame
                you just marked.
              </p>
            </div>
            <button
              type="button"
              class={`h-8 shrink-0 rounded-md border px-3 text-xs font-medium transition-colors ${
                $autoAdvance
                  ? 'border-primary/30 bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              aria-pressed={$autoAdvance}
              onclick={() => autoAdvance.set(!$autoAdvance)}
            >
              {$autoAdvance ? 'On' : 'Off'}
            </button>
          </div>

          <div class="space-y-3">
            <div>
              <h3
                id="settings-xmp-title"
                class="text-sm font-semibold text-foreground"
              >
                {t('settings.xmpHeading')}
              </h3>
              <p class="mt-1 text-xs leading-relaxed text-muted-foreground">
                {t('settings.xmpHelp')}
              </p>
            </div>

            <div
              class="flex items-center justify-between gap-4 rounded-md border bg-card p-4"
            >
              <div>
                <div class="text-sm font-medium text-foreground">
                  {t('settings.xmpWriteToggle')}
                </div>
                <p class="mt-0.5 text-xs text-muted-foreground">
                  {t('settings.xmpWriteHelp')}
                </p>
              </div>
              <Switch
                checked={$xmpEnabled}
                aria-label={t('settings.xmpWriteToggle')}
                onCheckedChange={(value) => xmpEnabled.set(value)}
              />
            </div>

            <div>
              <div
                id="xmp-naming-label"
                class="text-sm font-medium text-foreground"
              >
                {t('settings.xmpNaming')}
              </div>
              <p class="mt-0.5 text-xs text-muted-foreground">
                {t('settings.xmpNamingHelp')}
              </p>
              <div
                role="radiogroup"
                aria-labelledby="xmp-naming-label"
                class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
              >
                {#each xmpNamingOptions as option (option.value)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={$xmpNaming === option.value}
                    onclick={() => xmpNaming.set(option.value)}
                    class={`flex min-h-9 items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors ${
                      $xmpNaming === option.value
                        ? 'border-primary bg-primary/5 ring-2 ring-primary/20'
                        : 'bg-card hover:bg-accent'
                    }`}
                  >
                    <span class="text-sm font-semibold text-foreground">
                      {option.label}
                    </span>
                    <span class="font-mono text-xs text-muted-foreground">
                      {option.example}
                    </span>
                  </button>
                {/each}
              </div>
            </div>

            {#if $currentFolder}
              <div class="rounded-md border bg-card p-4">
                <p class="text-xs text-muted-foreground">
                  {t('settings.xmpCurrentFolderHelp')}
                </p>
                <div class="mt-3 flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onclick={handleExportFolderXmp}
                    disabled={xmpBusy}
                  >
                    {t('settings.xmpExportCurrentFolder')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onclick={handleImportFolderXmp}
                    disabled={xmpBusy}
                  >
                    {t('settings.xmpImportCurrentFolder')}
                  </Button>
                </div>
                {#if xmpStatus}
                  <p
                    class="mt-2 text-xs font-medium text-primary"
                    role="status"
                  >
                    {xmpStatus}
                  </p>
                {/if}
              </div>
            {/if}
          </div>
        </section>
      {:else if activeSection === 'loading'}
        <section aria-labelledby="settings-loading-title" class="space-y-5">
          <div>
            <h2
              id="settings-loading-title"
              class="text-lg font-semibold tracking-tight text-foreground"
            >
              {t('settings.loadingHeading')}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              Controls how photos and thumbnail previews are indexed when
              browsing folders.
            </p>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button
              type="button"
              onclick={() => handleModeChange('lazy')}
              class={`flex flex-col items-start rounded-md border p-4 text-left transition-colors ${
                $loadingMode === 'lazy'
                  ? 'border-primary bg-primary/5 ring-2 ring-primary/20'
                  : 'bg-card hover:bg-accent'
              }`}
              aria-pressed={$loadingMode === 'lazy'}
            >
              <div class="flex w-full items-center justify-between gap-2">
                <span class="text-sm font-semibold text-foreground"
                  >Lazy Loading (Recommended)</span
                >
                {#if $loadingMode === 'lazy'}
                  <span
                    class="rounded-full bg-primary/20 px-2 py-0.5 text-xs font-medium text-primary"
                    >{t('common.active')}</span
                  >
                {/if}
              </div>
              <p class="mt-2 text-xs text-muted-foreground">
                Renders photo metadata instantly and creates high-performance
                WebP thumbnails on-the-fly via the custom Rust protocol.
              </p>
            </button>

            <button
              type="button"
              onclick={() => handleModeChange('sync')}
              class={`flex flex-col items-start rounded-md border p-4 text-left transition-colors ${
                $loadingMode === 'sync'
                  ? 'border-primary bg-primary/5 ring-2 ring-primary/20'
                  : 'bg-card hover:bg-accent'
              }`}
              aria-pressed={$loadingMode === 'sync'}
            >
              <div class="flex w-full items-center justify-between gap-2">
                <span class="text-sm font-semibold text-foreground"
                  >Sequential Sync</span
                >
                {#if $loadingMode === 'sync'}
                  <span
                    class="rounded-full bg-primary/20 px-2 py-0.5 text-xs font-medium text-primary"
                    >{t('common.active')}</span
                  >
                {/if}
              </div>
              <p class="mt-2 text-xs text-muted-foreground">
                Indexes all folder thumbnails upfront with micro-sleeps to
                maintain smooth UI responsiveness before display.
              </p>
            </button>
          </div>
        </section>
      {:else if activeSection === 'shortcuts'}
        <section aria-labelledby="settings-shortcuts-title" class="space-y-5">
          <div>
            <h2
              id="settings-shortcuts-title"
              class="text-lg font-semibold tracking-tight text-foreground"
            >
              {t('settings.shortcutsHeading')}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              The same keys as the ? overlay, grouped by context.
            </p>
          </div>

          <div class="rounded-md border bg-card">
            <div class="border-b px-4 py-3">
              <h3
                class="flex items-center gap-2 text-sm font-semibold text-foreground"
              >
                <EyeIcon class="h-4 w-4 text-primary" />
                Photo Viewer
              </h3>
              <p class="mt-1 text-xs text-muted-foreground">
                The same keys as the ? overlay while a frame is open. Drag pans
                a zoomed frame. Double-click swaps 100% and 250%. The scroll
                wheel or a pinch zooms.
              </p>
            </div>
            <div class="px-4 py-1">
              <ShortcutSection context="viewer" />
            </div>
          </div>

          <div class="rounded-md border bg-card">
            <div class="border-b px-4 py-3">
              <h3
                class="flex items-center gap-2 text-sm font-semibold text-foreground"
              >
                <PlayIcon class="h-4 w-4 text-primary" />
                Slideshow
              </h3>
              <p class="mt-1 text-xs text-muted-foreground">
                Keys while a slideshow is playing. Fullscreen stays on F11.
              </p>
            </div>
            <div class="px-4 py-1">
              <ShortcutSection context="slideshow" />
            </div>
          </div>

          <div class="rounded-md border bg-card">
            <div class="border-b px-4 py-3">
              <h3
                class="flex items-center gap-2 text-sm font-semibold text-foreground"
              >
                <CompassIcon class="h-4 w-4 text-primary" />
                Grid
              </h3>
              <p class="mt-1 text-xs text-muted-foreground">
                Move through the folder, then mark frames without leaving the
                grid.
              </p>
            </div>
            <div class="px-4 py-1">
              <ShortcutSection context="grid" />
            </div>
          </div>
        </section>
      {:else if activeSection === 'about'}
        <section aria-labelledby="settings-about-title" class="space-y-5">
          <div>
            <h2
              id="settings-about-title"
              class="text-lg font-semibold tracking-tight text-foreground"
            >
              {t('settings.sectionAbout')}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              Lixa Gallery is a local desktop app for culling shoots. Photos,
              picks and thumbnails stay on this device — nothing is uploaded or
              synced.
            </p>
            <p class="mt-2 text-xs text-muted-foreground">
              Version {pkg.version} · Local-only
            </p>
          </div>

          <div class="rounded-md border bg-card p-4">
            <div class="flex items-start gap-3">
              <FileTextIcon class="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div class="min-w-0 flex-1 space-y-4">
                <div>
                  <h3 class="text-sm font-semibold text-foreground">
                    Diagnostics &amp; Troubleshooting
                  </h3>
                  <p
                    class="mt-0.5 text-xs leading-relaxed text-muted-foreground"
                  >
                    Logs are stored locally on your device to help troubleshoot
                    bugs, crashes, and performance issues.
                  </p>
                </div>

                <div>
                  <label
                    class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                    for="log-path"
                  >
                    Log Directory Location
                  </label>
                  <div
                    class="mt-1.5 flex flex-col gap-2 sm:flex-row sm:items-center"
                  >
                    <input
                      id="log-path"
                      type="text"
                      readonly
                      value={logDirPath || 'Loading log directory path...'}
                      class="w-full rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground focus:outline-none"
                    />
                    <div class="flex shrink-0 gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onclick={handleCopyLogPath}
                        class="flex items-center gap-1.5"
                        title="Copy log directory path"
                      >
                        {#if isCopied}
                          <CheckIcon class="h-4 w-4 text-green-500" />
                          <span>Copied</span>
                        {:else}
                          <CopyIcon class="h-4 w-4" />
                          <span>Copy</span>
                        {/if}
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        onclick={handleOpenLogs}
                        class="flex items-center gap-1.5"
                      >
                        <FolderOpenIcon class="h-4 w-4" />
                        <span>Open Folder</span>
                      </Button>
                    </div>
                  </div>
                  {#if statusMessage}
                    <p class="mt-2 text-xs font-medium text-primary">
                      {statusMessage}
                    </p>
                  {/if}
                </div>

                <div class="space-y-2">
                  <div
                    class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                  >
                    Diagnostic report
                  </div>
                  <p class="text-xs leading-relaxed text-muted-foreground">
                    Copies a short plain-text report (app version, OS, recent
                    logs) to your clipboard. File paths are scrubbed by default
                    — nothing is sent anywhere.
                  </p>
                  <div class="flex flex-wrap items-center gap-3">
                    <Button
                      variant="outline"
                      size="sm"
                      onclick={handleCopyDiagnosticReport}
                      disabled={isCopyingDiagnostic}
                      class="flex items-center gap-1.5"
                      title="Copy diagnostic report"
                    >
                      <CopyIcon class="h-4 w-4" />
                      <span>Copy Diagnostic Report</span>
                    </Button>
                    <label
                      class="flex items-center gap-2 text-xs text-muted-foreground"
                      for="include-file-paths"
                    >
                      <input
                        id="include-file-paths"
                        type="checkbox"
                        bind:checked={includeFilePaths}
                        class="h-4 w-4 accent-primary"
                      />
                      <span>Include file paths</span>
                    </label>
                  </div>
                  {#if diagnosticStatus}
                    <p class="text-xs font-medium text-primary">
                      {diagnosticStatus}
                    </p>
                  {/if}
                </div>

                <div class="rounded-md border bg-muted/30 p-3">
                  <div class="flex items-start gap-2.5">
                    <InfoIcon
                      class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                    />
                    <div class="text-xs leading-relaxed text-muted-foreground">
                      <p class="font-medium text-foreground">
                        How to report an issue:
                      </p>
                      <p class="mt-0.5">
                        When opening a bug report or feature request on GitHub,
                        attach the active <code
                          class="rounded bg-muted px-1 py-0.5 font-mono"
                          >Lixa Gallery.log</code
                        > file from this directory. It includes application event
                        logs, error stack traces, and crash information.
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="rounded-md border bg-card p-4">
            <div class="flex items-start gap-3">
              <ShieldCheckIcon class="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div class="space-y-2">
                <h3 class="text-sm font-semibold text-foreground">
                  Privacy &amp; Data Storage
                </h3>
                <p class="text-xs leading-relaxed text-muted-foreground">
                  Lixa Gallery operates 100% locally with zero network calls by
                  default. Photos are never uploaded or synced to external
                  servers. All picks and thumbnails are saved inside your
                  operating system's local application data directory.
                </p>
                <p
                  class="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground"
                >
                  <a
                    class="inline-flex items-center gap-1.5 font-medium text-primary underline underline-offset-2"
                    href="https://github.com/santhosh-chinnasamy/lixa-gallery"
                    target="_blank"
                    rel="noreferrer"
                  >
                    <GithubIcon class="h-3.5 w-3.5" />
                    GitHub Repository
                  </a>
                  <span aria-hidden="true">·</span>
                  <a
                    class="font-medium text-primary underline underline-offset-2"
                    href="https://github.com/santhosh-chinnasamy/lixa-gallery/blob/develop/PRIVACY.md"
                    target="_blank"
                    rel="noreferrer"
                  >
                    PRIVACY.md
                  </a>
                </p>
              </div>
            </div>
          </div>
        </section>
      {/if}
    </div>
  </div>
</div>

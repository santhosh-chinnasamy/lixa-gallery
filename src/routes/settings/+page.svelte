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
    reportError,
  } from '$lib/logger';
  import { autoAdvance, currentFolder } from '../../stores/galleryStore';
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
  import {
    preferences,
    type LoupeSurround,
  } from '../../stores/preferencesStore';
  import type { ExportFileType, ExportPreset } from '../../types/photo';
  import ShortcutSection from '../../components/ShortcutSection.svelte';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import CopyIcon from '@lucide/svelte/icons/copy';
  import CheckIcon from '@lucide/svelte/icons/check';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import InfoIcon from '@lucide/svelte/icons/info';
  import DownloadIcon from '@lucide/svelte/icons/download';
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
  import { t, type MessageKey } from '$lib/i18n';

  type SettingsSection =
    | 'appearance'
    | 'culling'
    | 'export'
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
      id: 'export',
      label: t('settings.sectionExport'),
      icon: DownloadIcon,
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
      .catch(() => {
        logDirPath = t('settings.logPathUnavailable');
      });
  });

  async function handleOpenLogs() {
    try {
      statusMessage = t('settings.logOpening');
      const opened = await openLogsFolder();
      statusMessage = t('settings.logOpened', { path: opened });
      setTimeout(() => {
        statusMessage = '';
      }, 4000);
    } catch (err) {
      statusMessage = t('settings.logOpenFailed', { error: `${err}` });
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
      statusMessage = t('settings.logCopyFailed');
    }
  }

  async function handleCopyDiagnosticReport() {
    isCopyingDiagnostic = true;
    diagnosticStatus = t('settings.diagnosticBuilding');
    try {
      const report = await getDiagnosticReport(includeFilePaths);
      await navigator.clipboard.writeText(report);
      diagnosticStatus = includeFilePaths
        ? t('settings.diagnosticCopiedWithPaths')
        : t('settings.diagnosticCopiedRedacted');
    } catch (err) {
      diagnosticStatus = t('settings.diagnosticCopyFailed', {
        error: `${err}`,
      });
    } finally {
      isCopyingDiagnostic = false;
      setTimeout(() => {
        diagnosticStatus = '';
      }, 6000);
    }
  }

  const themeOptions: {
    value: ThemePreference;
    label: MessageKey;
    description: MessageKey;
    icon: typeof SunIcon;
  }[] = [
    {
      value: 'light',
      label: 'settings.themeLight',
      description: 'settings.themeLightHelp',
      icon: SunIcon,
    },
    {
      value: 'dark',
      label: 'settings.themeDark',
      description: 'settings.themeDarkHelp',
      icon: MoonIcon,
    },
    {
      value: 'system',
      label: 'settings.themeSystem',
      description: 'settings.themeSystemHelp',
      icon: MonitorIcon,
    },
  ];

  const loupeSurroundOptions: {
    value: LoupeSurround;
    label: MessageKey;
  }[] = [
    {
      value: 'dark',
      label: 'settings.loupeSurroundDarkNeutral',
    },
    {
      value: 'midgrey',
      label: 'settings.loupeSurroundMidGrey',
    },
  ];

  const exportPresetOptions: {
    value: ExportPreset;
    label: MessageKey;
  }[] = [
    {
      value: 'keep_folder_structure',
      label: 'export.presetKeepFolderStructure',
    },
    { value: 'flat_folder', label: 'export.presetFlatFolder' },
    {
      value: 'subfolder_by_status',
      label: 'export.presetSubfolderByStatus',
    },
  ];

  const exportFileTypeOptions: {
    value: ExportFileType;
    label: MessageKey;
  }[] = [
    { value: 'raw_and_jpeg', label: 'export.fileTypeRawAndJpeg' },
    { value: 'jpeg_only', label: 'export.fileTypeJpegOnly' },
    { value: 'raw_only', label: 'export.fileTypeRawOnly' },
    { value: 'heic_only', label: 'export.fileTypeHeicOnly' },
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
          class={`flex min-h-9 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors ${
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
              {t('settings.themeDescription')}
            </p>
          </div>

          <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {#each themeOptions as option (option.value)}
              <button
                type="button"
                onclick={() => themePreference.set(option.value)}
                class={`flex min-h-9 flex-col items-start rounded-md border p-3 text-left transition-colors ${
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
                    {t(option.label)}
                  </span>
                  {#if $themePreference === option.value}
                    <span
                      class="rounded-full bg-primary/20 px-2 py-0.5 text-xs font-medium text-primary"
                      >{t('common.active')}</span
                    >
                  {/if}
                </div>
                <p class="mt-2 text-xs text-muted-foreground">
                  {t(option.description)}
                </p>
              </button>
            {/each}
          </div>
          {#if $themePreference === 'system'}
            <p class="text-xs text-muted-foreground">
              {t(
                $themeIsDark
                  ? 'settings.themeSystemDark'
                  : 'settings.themeSystemLight',
              )}
            </p>
          {/if}

          <div class="space-y-2">
            <div>
              <div
                id="loupe-surround-label"
                class="text-sm font-medium text-foreground"
              >
                {t('settings.loupeSurround')}
              </div>
              <p class="mt-0.5 text-xs text-muted-foreground">
                {t('settings.loupeSurroundHelp')}
              </p>
              <div
                role="radiogroup"
                aria-labelledby="loupe-surround-label"
                class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
              >
                {#each loupeSurroundOptions as option (option.value)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={$preferences.loupeSurround === option.value}
                    onclick={() =>
                      preferences.patch({ loupeSurround: option.value })}
                    class={`flex min-h-9 items-center justify-center rounded-md border px-3 py-2 text-center text-sm font-semibold transition-colors ${
                      $preferences.loupeSurround === option.value
                        ? 'border-primary bg-primary/5 text-foreground ring-2 ring-primary/20'
                        : 'bg-card text-muted-foreground hover:bg-accent'
                    }`}
                  >
                    {t(option.label)}
                  </button>
                {/each}
              </div>
            </div>
          </div>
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
              {t('settings.cullingDescription')}
            </p>
          </div>

          <div
            class="flex items-center justify-between gap-4 rounded-md border bg-card p-4"
          >
            <div>
              <div class="text-sm font-medium text-foreground">
                {t('settings.autoAdvance')}
              </div>
              <p class="mt-0.5 text-xs text-muted-foreground">
                {t('settings.autoAdvanceHelp')}
              </p>
            </div>
            <button
              type="button"
              class={`min-h-9 shrink-0 rounded-md border px-3 text-xs font-medium transition-colors ${
                $autoAdvance
                  ? 'border-primary/30 bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              aria-pressed={$autoAdvance}
              onclick={() => autoAdvance.set(!$autoAdvance)}
            >
              {$autoAdvance
                ? t('settings.autoAdvanceOn')
                : t('settings.autoAdvanceOff')}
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
                    class="min-h-9"
                    onclick={handleExportFolderXmp}
                    disabled={xmpBusy}
                  >
                    {t('settings.xmpExportCurrentFolder')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    class="min-h-9"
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
      {:else if activeSection === 'export'}
        <section aria-labelledby="settings-export-title" class="space-y-5">
          <div>
            <h2
              id="settings-export-title"
              class="text-lg font-semibold tracking-tight text-foreground"
            >
              {t('settings.sectionExport')}
            </h2>
            <p class="mt-1 text-sm text-muted-foreground">
              {t('settings.exportDescription')}
            </p>
          </div>

          <div>
            <div
              id="export-preset-label"
              class="text-sm font-medium text-foreground"
            >
              {t('settings.exportDefaultPreset')}
            </div>
            <div
              role="radiogroup"
              aria-labelledby="export-preset-label"
              class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {#each exportPresetOptions as option (option.value)}
                <button
                  type="button"
                  role="radio"
                  aria-checked={$preferences.defaultExportPreset ===
                    option.value}
                  onclick={() =>
                    preferences.patch({
                      defaultExportPreset: option.value,
                    })}
                  class={`flex min-h-9 items-center justify-center rounded-md border px-3 py-2 text-center text-sm font-semibold transition-colors ${
                    $preferences.defaultExportPreset === option.value
                      ? 'border-primary bg-primary/5 text-foreground ring-2 ring-primary/20'
                      : 'bg-card text-muted-foreground hover:bg-accent'
                  }`}
                >
                  {t(option.label)}
                </button>
              {/each}
            </div>
          </div>

          <div>
            <div
              id="export-file-type-label"
              class="text-sm font-medium text-foreground"
            >
              {t('settings.exportDefaultFileType')}
            </div>
            <div
              role="radiogroup"
              aria-labelledby="export-file-type-label"
              class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
            >
              {#each exportFileTypeOptions as option (option.value)}
                <button
                  type="button"
                  role="radio"
                  aria-checked={$preferences.defaultExportFileType ===
                    option.value}
                  onclick={() =>
                    preferences.patch({
                      defaultExportFileType: option.value,
                    })}
                  class={`flex min-h-9 items-center justify-center rounded-md border px-3 py-2 text-center text-sm font-semibold transition-colors ${
                    $preferences.defaultExportFileType === option.value
                      ? 'border-primary bg-primary/5 text-foreground ring-2 ring-primary/20'
                      : 'bg-card text-muted-foreground hover:bg-accent'
                  }`}
                >
                  {t(option.label)}
                </button>
              {/each}
            </div>
          </div>

          <div
            class="flex items-center justify-between gap-4 rounded-md border bg-card p-4"
          >
            <div>
              <div class="text-sm font-medium text-foreground">
                {t('export.clearFlagAfterMove')}
              </div>
              <p class="mt-0.5 text-xs text-muted-foreground">
                {t('export.clearFlagAfterMoveHelp')}
              </p>
            </div>
            <Switch
              checked={$preferences.defaultClearFlagAfterMove}
              aria-label={t('export.clearFlagAfterMove')}
              onCheckedChange={(value) =>
                preferences.patch({ defaultClearFlagAfterMove: value })}
            />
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
              {t('settings.shortcutsDescription')}
            </p>
          </div>

          <div class="rounded-md border bg-card">
            <div class="border-b px-4 py-3">
              <h3
                class="flex items-center gap-2 text-sm font-semibold text-foreground"
              >
                <EyeIcon class="h-4 w-4 text-primary" />
                {t('settings.shortcutsViewerHeading')}
              </h3>
              <p class="mt-1 text-xs text-muted-foreground">
                {t('settings.shortcutsViewerHelp')}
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
                {t('settings.shortcutsSlideshowHeading')}
              </h3>
              <p class="mt-1 text-xs text-muted-foreground">
                {t('settings.shortcutsSlideshowHelp')}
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
                {t('settings.shortcutsGridHeading')}
              </h3>
              <p class="mt-1 text-xs text-muted-foreground">
                {t('settings.shortcutsGridHelp')}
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
              {t('settings.aboutDescription')}
            </p>
            <p class="mt-2 text-xs text-muted-foreground">
              {t('settings.aboutOfflineFonts')}
            </p>
            <p class="mt-1 text-xs text-muted-foreground">
              {t('settings.aboutZeroTelemetry')}
            </p>
            <p class="mt-2 text-xs text-muted-foreground">
              {t('settings.aboutVersion', { version: pkg.version })}
            </p>
          </div>

          <div class="rounded-md border bg-card p-4">
            <div class="flex items-start gap-3">
              <FileTextIcon class="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div class="min-w-0 flex-1 space-y-4">
                <div>
                  <h3 class="text-sm font-semibold text-foreground">
                    {t('settings.diagnosticsHeading')}
                  </h3>
                  <p
                    class="mt-0.5 text-xs leading-relaxed text-muted-foreground"
                  >
                    {t('settings.diagnosticsHelp')}
                  </p>
                </div>

                <div>
                  <label
                    class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                    for="log-path"
                  >
                    {t('settings.logDirectoryLabel')}
                  </label>
                  <div
                    class="mt-1.5 flex flex-col gap-2 sm:flex-row sm:items-center"
                  >
                    <input
                      id="log-path"
                      type="text"
                      readonly
                      value={logDirPath || t('settings.logDirectoryLoading')}
                      class="w-full rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground focus:outline-none"
                    />
                    <div class="flex shrink-0 gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onclick={handleCopyLogPath}
                        class="flex min-h-9 items-center gap-1.5"
                        title={t('settings.logCopyPathTitle')}
                      >
                        {#if isCopied}
                          <CheckIcon class="h-4 w-4 text-green-500" />
                          <span>{t('common.copied')}</span>
                        {:else}
                          <CopyIcon class="h-4 w-4" />
                          <span>{t('common.copy')}</span>
                        {/if}
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        onclick={handleOpenLogs}
                        class="flex min-h-9 items-center gap-1.5"
                      >
                        <FolderOpenIcon class="h-4 w-4" />
                        <span>{t('common.openFolder')}</span>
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
                    {t('settings.diagnosticReportLabel')}
                  </div>
                  <p class="text-xs leading-relaxed text-muted-foreground">
                    {t('settings.diagnosticReportHelp')}
                  </p>
                  <div class="flex flex-wrap items-center gap-3">
                    <Button
                      variant="outline"
                      size="sm"
                      onclick={handleCopyDiagnosticReport}
                      disabled={isCopyingDiagnostic}
                      class="flex min-h-9 items-center gap-1.5"
                      title={t('settings.diagnosticCopyTitle')}
                    >
                      <CopyIcon class="h-4 w-4" />
                      <span>{t('settings.diagnosticCopyButton')}</span>
                    </Button>
                    <label
                      class="flex min-h-9 items-center gap-2 text-xs text-muted-foreground"
                      for="include-file-paths"
                    >
                      <input
                        id="include-file-paths"
                        type="checkbox"
                        bind:checked={includeFilePaths}
                        class="h-4 w-4 accent-primary"
                      />
                      <span>{t('settings.diagnosticIncludeFilePaths')}</span>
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
                        {t('settings.issueReportHeading')}
                      </p>
                      <p class="mt-0.5">
                        {t('settings.issueReportHelp')}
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
                  {t('settings.privacyHeading')}
                </h3>
                <p class="text-xs leading-relaxed text-muted-foreground">
                  {t('settings.privacyHelp')}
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
                    {t('settings.privacyGithubRepo')}
                  </a>
                  <span aria-hidden="true">·</span>
                  <a
                    class="font-medium text-primary underline underline-offset-2"
                    href="https://github.com/santhosh-chinnasamy/lixa-gallery/blob/develop/PRIVACY.md"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('settings.privacyPolicyLink')}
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

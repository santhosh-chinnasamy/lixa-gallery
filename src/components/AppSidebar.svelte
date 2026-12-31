<script lang="ts">
  import { page } from '$app/state';
  import * as Sidebar from '$lib/components/ui/sidebar';
  import FlagIcon from '@lucide/svelte/icons/flag';
  import LayoutGridIcon from '@lucide/svelte/icons/layout-grid';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import HouseIcon from '@lucide/svelte/icons/house';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import {
    favorites,
    recentFolders,
    currentFolder,
    currentFolderFavoritesCount,
    clearPhotos,
  } from '../stores/galleryStore';
  import { loadPath } from './common/ImageOperations';
  import { goto } from '$app/navigation';
  import FolderExplorer from './FolderExplorer.svelte';
  import { folderDisplayName } from '../lib/pathMatch';
  import { probe } from '$lib/debugProbe';
  import { t, tp } from '$lib/i18n';

  let isRecentOpen = $state(true);

  const libraryItems = [
    {
      title: t('nav.allPhotos'),
      url: '/',
      icon: LayoutGridIcon,
    },
  ];

  const cullingItems = [
    {
      title: t('nav.picks'),
      url: '/picks',
      icon: FlagIcon,
    },
  ];

  function isActive(url: string) {
    return page.url.pathname === url;
  }

  function handleHomeClick() {
    probe('sidebar.homeClick', { path: page.url.pathname });
    clearPhotos();
    void goto('/').then(
      () => probe('sidebar.homeClick.done'),
      (error) =>
        probe('sidebar.homeClick.fail', {
          err: error instanceof Error ? error.message : String(error),
        }),
    );
  }

  function handleRecentClick(path: string) {
    probe('sidebar.recentClick', { path });
    loadPath(path);
    void goto('/').then(
      () => probe('sidebar.recentClick.done'),
      (error) =>
        probe('sidebar.recentClick.fail', {
          err: error instanceof Error ? error.message : String(error),
        }),
    );
  }

  function handleNavClick(url: string) {
    probe('sidebar.navClick', { url, from: page.url.pathname });
  }

  function toggleRecent() {
    isRecentOpen = !isRecentOpen;
  }
</script>

<Sidebar.Root variant="sidebar" collapsible="icon" class="border-r bg-sidebar">
  <Sidebar.Header
    class="flex h-auto min-h-10 flex-row items-center justify-between gap-1 border-b px-2 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:px-1 group-data-[collapsible=icon]:py-2"
  >
    <button
      onclick={handleHomeClick}
      class="flex min-h-8 min-w-0 items-center gap-2 rounded-md px-1 py-1 transition-opacity hover:opacity-80 group-data-[collapsible=icon]:hidden max-md:min-h-9"
      title={t('nav.goToHome')}
    >
      <span class="truncate text-base font-semibold tracking-tight"
        >{t('nav.appName')}</span
      >
    </button>
    <div
      class="min-w-0 flex-1 self-stretch group-data-[collapsible=icon]:hidden"
      data-tauri-drag-region
      aria-hidden="true"
    ></div>
    <button
      onclick={handleHomeClick}
      class="hidden h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent group-data-[collapsible=icon]:flex max-md:h-9 max-md:w-9"
      title={t('nav.home')}
      aria-label={t('nav.home')}
    >
      <HouseIcon size={18} />
    </button>
    <Sidebar.Trigger
      title={t('nav.toggleSidebar')}
      aria-label={t('nav.toggleSidebar')}
      class="h-8 w-8 shrink-0 max-md:h-9 max-md:w-9"
    />
  </Sidebar.Header>

  <Sidebar.Content>
    <Sidebar.Group>
      <Sidebar.GroupLabel
        class="px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground group-data-[collapsible=icon]:hidden"
        >{t('nav.library')}</Sidebar.GroupLabel
      >
      <Sidebar.GroupContent>
        <Sidebar.Menu>
          {#each libraryItems as item (item.title)}
            <Sidebar.MenuItem>
              <Sidebar.MenuButton
                class={`w-full justify-start gap-3 px-4 py-2 transition-colors ${isActive(item.url) ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'}`}
              >
                {#snippet child({ props })}
                  <a
                    href={item.url}
                    {...props}
                    class="flex min-h-8 w-full items-center gap-3 py-1.5 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0 max-md:min-h-9"
                    title={item.title}
                    onclick={() => handleNavClick(item.url)}
                  >
                    <item.icon
                      size={20}
                      class={isActive(item.url)
                        ? 'text-primary'
                        : 'text-muted-foreground'}
                    />
                    <span class="text-sm group-data-[collapsible=icon]:hidden"
                      >{item.title}</span
                    >
                  </a>
                {/snippet}
              </Sidebar.MenuButton>
            </Sidebar.MenuItem>
          {/each}

          <!-- Dynamic Recent Folders -->
          <Sidebar.MenuItem class="group-data-[collapsible=icon]:hidden">
            <Sidebar.MenuButton
              onclick={toggleRecent}
              aria-expanded={isRecentOpen}
              class="min-h-8 w-full justify-between gap-3 px-4 py-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground max-md:min-h-9"
            >
              <div class="flex items-center gap-3">
                <FolderIcon size={20} class="text-muted-foreground" />
                <span class="text-sm">{t('nav.recentFolders')}</span>
              </div>
              <ChevronRightIcon
                size={16}
                class={`transition-transform ${isRecentOpen ? 'rotate-90' : ''}`}
              />
            </Sidebar.MenuButton>

            {#if isRecentOpen}
              <Sidebar.MenuSub>
                {#if $recentFolders.length === 0}
                  <Sidebar.MenuSubItem
                    class="px-9 py-1 text-xs italic text-muted-foreground"
                  >
                    {t('nav.noRecentFolders')}
                  </Sidebar.MenuSubItem>
                {:else}
                  {#each $recentFolders as path}
                    <Sidebar.MenuSubItem>
                      <button
                        onclick={() => handleRecentClick(path)}
                        class={`flex min-h-8 w-full items-center gap-2 rounded-md px-3 py-1.5 text-left text-sm transition-colors max-md:min-h-9 ${$currentFolder === path ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'}`}
                        title={path}
                      >
                        <span class="truncate">{folderDisplayName(path)}</span>
                      </button>
                    </Sidebar.MenuSubItem>
                  {/each}
                {/if}
              </Sidebar.MenuSub>
            {/if}
          </Sidebar.MenuItem>
        </Sidebar.Menu>
      </Sidebar.GroupContent>
    </Sidebar.Group>

    <Sidebar.Group class="mt-4">
      <Sidebar.GroupLabel
        class="px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground group-data-[collapsible=icon]:hidden"
        >{t('nav.culling')}</Sidebar.GroupLabel
      >
      <Sidebar.GroupContent>
        <Sidebar.Menu>
          {#each cullingItems as item (item.title)}
            <Sidebar.MenuItem>
              <Sidebar.MenuButton
                class={`w-full justify-start gap-3 px-4 py-2 transition-colors ${isActive(item.url) ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'}`}
              >
                {#snippet child({ props })}
                  <a
                    href={item.url}
                    {...props}
                    class="flex min-h-8 w-full items-center gap-3 py-1.5 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0 max-md:min-h-9"
                    title={item.title}
                    onclick={() => handleNavClick(item.url)}
                  >
                    <item.icon
                      size={20}
                      class={isActive(item.url)
                        ? 'text-primary'
                        : 'text-muted-foreground'}
                    />
                    <span class="text-sm group-data-[collapsible=icon]:hidden"
                      >{item.title}</span
                    >
                    {#if item.url === '/picks'}
                      {@const onPicksPage = page.url.pathname === '/picks'}
                      {@const badgeCount = onPicksPage
                        ? $favorites.size
                        : $currentFolder
                          ? $currentFolderFavoritesCount
                          : $favorites.size}
                      {#if badgeCount > 0}
                        <Sidebar.MenuBadge
                          class="ml-auto bg-primary text-[11px] font-medium text-primary-foreground"
                          title={onPicksPage
                            ? tp(
                                badgeCount,
                                'pickedCount.one',
                                'pickedCount.other',
                              )
                            : t('nav.pickedInFolder', { count: badgeCount })}
                        >
                          {badgeCount}
                        </Sidebar.MenuBadge>
                        <span
                          class="absolute right-1 top-1 hidden h-1.5 w-1.5 rounded-full bg-primary group-data-[collapsible=icon]:block"
                          title={onPicksPage
                            ? tp(
                                badgeCount,
                                'pickedCount.one',
                                'pickedCount.other',
                              )
                            : t('nav.pickedInFolder', { count: badgeCount })}
                        ></span>
                      {/if}
                    {/if}
                  </a>
                {/snippet}
              </Sidebar.MenuButton>
            </Sidebar.MenuItem>
          {/each}
        </Sidebar.Menu>
      </Sidebar.GroupContent>
    </Sidebar.Group>

    {#if $currentFolder}
      <Sidebar.Group
        class="mt-4 flex min-h-0 flex-1 flex-col overflow-hidden group-data-[collapsible=icon]:hidden"
      >
        <Sidebar.GroupLabel
          class="px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground group-data-[collapsible=icon]:hidden"
          >{t('nav.workspace')}</Sidebar.GroupLabel
        >
        <Sidebar.GroupContent class="flex-1 overflow-hidden">
          <FolderExplorer inSidebar={true} />
        </Sidebar.GroupContent>
      </Sidebar.Group>
    {/if}
  </Sidebar.Content>

  <Sidebar.Footer
    class="border-t p-2 group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:justify-center"
  >
    <Sidebar.Menu>
      <Sidebar.MenuItem>
        <Sidebar.MenuButton
          class={`w-full justify-start gap-3 px-4 py-2 transition-colors ${isActive('/settings') ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'}`}
        >
          {#snippet child({ props })}
            <a
              href="/settings"
              {...props}
              class="flex min-h-8 w-full items-center gap-3 py-1.5 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0 max-md:min-h-9"
              title={t('nav.settings')}
              onclick={() => handleNavClick('/settings')}
            >
              <SettingsIcon
                size={20}
                class={isActive('/settings')
                  ? 'text-primary'
                  : 'text-muted-foreground'}
              />
              <span class="text-sm group-data-[collapsible=icon]:hidden"
                >{t('nav.settings')}</span
              >
            </a>
          {/snippet}
        </Sidebar.MenuButton>
      </Sidebar.MenuItem>
    </Sidebar.Menu>
  </Sidebar.Footer>
</Sidebar.Root>

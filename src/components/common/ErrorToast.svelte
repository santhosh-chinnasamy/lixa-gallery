<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import Info from '@lucide/svelte/icons/info';
  import X from '@lucide/svelte/icons/x';
  import { toasts } from '../../stores/toastStore';

  function runAction(id: number, action: { label: string; run: () => void }) {
    action.run();
    toasts.dismiss(id);
  }
</script>

{#if $toasts.length > 0}
  <div
    class="pointer-events-none fixed bottom-8 right-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] flex-col gap-2"
    role="region"
    aria-label="Notifications"
  >
    {#each $toasts as toast (toast.id)}
      {@const info = toast.tone === 'info'}
      <div
        class="pointer-events-auto flex items-start gap-3 rounded-xl border bg-background px-4 py-3 text-sm shadow-lg {info
          ? 'border-border'
          : 'border-destructive/30'}"
        role={info ? 'status' : 'alert'}
      >
        {#if info}
          <Info size={18} class="mt-0.5 shrink-0 text-muted-foreground" />
        {:else}
          <CircleAlert size={18} class="mt-0.5 shrink-0 text-destructive" />
        {/if}
        <p class="min-w-0 flex-1 break-words text-foreground">
          {toast.message}
        </p>
        {#if toast.action}
          <button
            type="button"
            class="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
            onclick={() => toast.action && runAction(toast.id, toast.action)}
          >
            {toast.action.label}
          </button>
        {/if}
        <button
          type="button"
          class="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent"
          aria-label="Dismiss"
          onclick={() => toasts.dismiss(toast.id)}
        >
          <X size={14} />
        </button>
      </div>
    {/each}
  </div>
{/if}

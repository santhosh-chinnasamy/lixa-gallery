<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import Unplug from '@lucide/svelte/icons/unplug';
  import { sourceStatus } from '../stores/sourceStatusStore';

  let { onRetry, onDismiss }: { onRetry: () => void; onDismiss: () => void } =
    $props();

  const status = $derived($sourceStatus);
</script>

{#if status}
  <div
    role="alert"
    class="shrink-0 border-b border-border bg-card px-4 py-3 text-foreground"
  >
    <div class="flex min-w-0 flex-wrap items-start gap-3">
      <Unplug
        size={20}
        class="mt-0.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      <div class="min-w-0 flex-1 basis-56">
        <p class="text-sm font-medium text-foreground">Source unavailable</p>
        <p class="break-all text-sm text-muted-foreground">
          {status.path}: {status.reason}
        </p>
      </div>
      <div class="flex shrink-0 flex-wrap gap-2">
        <Button type="button" class="min-h-9 shrink-0" onclick={onRetry}>
          Retry
        </Button>
        <Button
          type="button"
          variant="outline"
          class="min-h-9 shrink-0"
          onclick={onDismiss}
        >
          Dismiss
        </Button>
      </div>
    </div>
  </div>
{/if}

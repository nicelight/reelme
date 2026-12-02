<script lang="ts">
  import Wordmark from '../brand/Wordmark.svelte';
  /** First-visitor event form. The parent persists the chosen action with the
   * start request; the server owns the date, automatic name and one-time setup. */
  import { participantRanges, type EventSetup } from '../../shared/events';
  import EventForm from '../../../packages/booth-ui/EventForm.svelte';
  import './story/assets/fonts.css';
  let { busy, error, initial, onsave, onskip }: {
    busy: boolean; error: string;
    initial?: Extract<EventSetup, { action: 'save' }>;
    onsave: (details: Extract<EventSetup, { action: 'save' }>) => void;
    onskip: () => void;
  } = $props();
</script>
<EventForm {busy} {error} {initial} {onsave} {onskip} {participantRanges}>
  {#snippet logo()}<Wordmark />{/snippet}
</EventForm>

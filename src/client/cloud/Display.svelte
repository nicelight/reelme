<script lang="ts">
  import { api } from './api';
  import type { TodayDisplay } from '../../shared/display';
  import Display from '../../../packages/results-display/Display.svelte';
  import logo from '../brand/reelme.svg';
  import './results-prototype/assets/fonts.css';
  let { onunauthorized }: { onunauthorized: () => void } = $props();

  function videoHref(id: string, event: string, page: number) {
    const params = new URLSearchParams({video:id, from:location.pathname, displayPage:String(page), displayEvent:event});
    return '/results?' + params;
  }
</script>

<Display medium="видео" {logo} storageKey="reelme.results.pages" publicScreen={location.pathname === '/results'}
  today={signal => api<TodayDisplay>('/display/today', {signal})} command={api} viewHref={videoHref} {onunauthorized}/>

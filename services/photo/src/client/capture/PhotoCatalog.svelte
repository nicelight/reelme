<script lang="ts">
  import { onDestroy } from 'svelte';
  import CatalogSurface from '../../../../../packages/booth-ui/CatalogSurface.svelte';
  import type { BoothUsb } from '../../../../../packages/canon-webusb/booth-usb.svelte';
  import PhotoCameraPanel from './PhotoCameraPanel.svelte';
  import Cover from './Cover.svelte';
  import type { Story } from './api';
  import wordmark from '../cloud/assets/reelme.svg';

  let {items, accessKey, activeId, busy, error, camera: usb, onbrowse, onbegin, onrefresh, onback}:{
    items:Story[]; accessKey:string; activeId:string; busy:boolean; error:string; camera:BoothUsb;
    onbrowse:(story:Story)=>void; onbegin:(story:Story)=>void; onrefresh:()=>void; onback:()=>void;
  } = $props();
  let selected = $derived(Math.max(0, items.findIndex(item => item.id === activeId)));
  let transitioning = $state(false);
  let requestedId = $state('');
  let requested = $derived(transitioning ? Math.max(0,items.findIndex(item => item.id === requestedId)) : selected);
  let wrapped = $state<string[]>([]);
  let previousId = $state('');
  let teleported = $state(false);
  let revision = 0;
  onDestroy(() => { revision++; });
  const wait = (ms:number) => new Promise(resolve => setTimeout(resolve,ms));

  function relative(index:number, center = selected) {
    const count = items.length;
    const distance = (index - center + count) % count;
    return distance > count / 2 ? distance - count : distance;
  }

  async function select(index:number) {
    if (busy || !items.length) return;
    const next = (index + items.length) % items.length;
    const item = items[next]!;
    const version = ++revision;
    requestedId = item.id;
    if (next === selected || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      transitioning = false; wrapped = []; teleported = false; previousId = '';
      onbrowse(item);
      return;
    }
    transitioning = true;
    wrapped = items.filter((_,i) => Math.abs(relative(i) - relative(i,next)) > 2).map(item => item.id);
    teleported = false;
    await wait(140);
    if (revision !== version) return;
    previousId = items[selected]?.id || '';
    teleported = true;
    onbrowse(item);
    await wait(600);
    if (revision !== version) return;
    transitioning = false; wrapped = []; teleported = false; previousId = '';
  }
  function keyboard(event:KeyboardEvent) {
    if (!(event.target instanceof HTMLElement) || event.target.closest('input,select,textarea,dialog') || document.querySelector('dialog[open]')) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    void select(requested + (event.key === 'ArrowLeft' ? -1 : 1));
  }
</script>
<svelte:window onkeydown={keyboard}/>
<CatalogSurface {items} {selected} {requested} {relative} {wrapped} {teleported} {previousId} {transitioning}
  {busy} loading={busy && !items.length} {error} photo {select} choose={onbegin} {onback} {onrefresh}>
  {#snippet logo()}<img class="brand" src={wordmark} alt="ReelMe" width="576" height="126">{/snippet}
  {#snippet camera()}<PhotoCameraPanel camera={usb} />{/snippet}
  {#snippet media(item)}<Cover path={item.coverUrl} {accessKey} alt={item.description}/>{/snippet}
</CatalogSurface>
<style>
  .brand {display:inline-block;width:auto;height:1.24em;vertical-align:middle}
</style>

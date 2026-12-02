<script lang="ts">
  import Wordmark from '../../brand/Wordmark.svelte';
  import { boothCamera } from '../camera-context';
  import CameraPanel from '../CameraPanel.svelte';
  /** Shared story carousel. Capture mode may begin a session through its callback;
   * Capture opens after the covers and selected player are ready. Unchanged cards
   * stay mounted during a refresh; previewOnly uses native public media. */
  import { onDestroy, tick, untrack } from 'svelte';
  import { type CatalogItem } from '../../../shared/capture';
  import ProtectedMedia from '../ProtectedMedia.svelte';
  import { createStoryMedia, storyMediaPath, type StoryMedia } from './media';
  import CatalogSurface from '../../../../packages/booth-ui/CatalogSurface.svelte';
  import './assets/fonts.css';
  let { items: incoming, activeId, installationKey, loading, error, busy, onbrowse, onbegin, onback, onrefresh, previewOnly = false }: {
    items: CatalogItem[]; activeId?: string; installationKey: string; loading: boolean; error: string; busy: boolean; previewOnly?: boolean;
    onbrowse: (item: CatalogItem) => void; onbegin: (item: CatalogItem) => void; onback: () => void; onrefresh: () => void;
  } = $props();
  const usb = boothCamera()?.usb;
  let selected = $state(0);
  let requested = $state(0);
  let movement = 0;
  let wrapped = $state<string[]>([]);
  let previousId = $state<string>();
  let teleported = $state(false);
  let transitioning = $state(false);
  let gallery = $state<HTMLElement>();
  let disposed = false;
  let identity = '';
  const media = createStoryMedia();
  let installationItems = $state.raw<CatalogItem[]>([]);
  let items = $derived(previewOnly ? incoming : installationItems);
  let prepared = $state.raw<ReadonlyMap<string, StoryMedia>>(new Map());
  const unavailable: StoryMedia = { url: '' };
  let catalogPreparing = $state(false);
  let loadingCovers = $state(false);
  let staged: CatalogItem[] | undefined;
  let stagedKey: string | undefined;
  onDestroy(() => { disposed = true; movement++; media.dispose(); });
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const source = (item: CatalogItem, id: string) => previewOnly ? undefined : prepared.get(storyMediaPath(item.id, id)) ?? unavailable;
  function relative(index: number, center = selected) {
    const count = items.length;
    if (!count) return 0;
    const distance = (index - center + count) % count;
    return distance > count / 2 ? distance - count : distance;
  }
  $effect(() => {
    const next = incoming;
    const key = installationKey;
    const wanted = activeId;
    if (!previewOnly) {
      untrack(() => {
        if (next !== staged || key !== stagedKey) void replaceCatalog(next, wanted, key);
        else if (wanted && !catalogPreparing) {
          const index = items.findIndex(item => item.id === wanted);
          if (index >= 0 && index !== selected && index !== requested) void select(index, false);
        }
      });
      return;
    }
    const nextIdentity = items.map(item => item.id).join(',');
    const index = items.findIndex(item => item.id === activeId);
    if (nextIdentity !== identity) {
      identity = nextIdentity; movement++; transitioning = false; wrapped = []; teleported = false; previousId = undefined;
      selected = Math.max(0, index); requested = selected;
    } else if (index >= 0 && index !== selected && index !== requested) {
      void select(index, false);
    }
  });
  async function retireExcept(next: ReadonlyMap<string, StoryMedia>, revision: number) {
    prepared = next;
    await tick();
    if (!disposed && revision === movement) media.retain(next);
  }
  async function replaceCatalog(next: CatalogItem[], wanted: string | undefined, key: string) {
    if (stagedKey !== undefined && stagedKey !== key) {
      media.dispose(); installationItems = []; prepared = new Map();
    }
    staged = next; stagedKey = key;
    const revision = ++movement;
    const center = Math.max(0, next.findIndex(item => item.id === wanted));
    catalogPreparing = next.length > 0;
    loadingCovers = catalogPreparing;
    const resources = await media.prepare(next, center, key, prepared, () => { loadingCovers = false; });
    if (disposed || revision !== movement) return;
    installationItems = next;
    selected = center; requested = center;
    wrapped = []; teleported = false; previousId = undefined; transitioning = false; catalogPreparing = false;
    void retireExcept(resources, revision);
  }
  function pauseVideos() { gallery?.querySelectorAll('video').forEach(video => video.pause()); }
  async function select(index: number, notify = true) {
    if (!items.length || loading || busy || catalogPreparing) return;
    const next = (index + items.length) % items.length;
    requested = next;
    const revision = ++movement;
    if (next === selected && previewOnly) { transitioning = false; wrapped = []; teleported = false; if (notify) onbrowse(items[next]!); return; }
    pauseVideos(); transitioning = true;
    const nextMedia = previewOnly ? undefined : await media.prepare(items, next, installationKey, prepared);
    if (disposed || revision !== movement) return;
    if (next === selected || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      wrapped = []; teleported = false; selected = next; previousId = undefined; transitioning = false;
      if (nextMedia) void retireExcept(nextMedia, revision);
      if (notify) onbrowse(items[next]!);
      return;
    }
    if (nextMedia) prepared = new Map([...prepared, ...nextMedia]);
    wrapped = items.flatMap((item, i) => Math.abs(relative(i) - relative(i, next)) > 2 ? [item.id] : []);
    teleported = false;
    await wait(140);
    if (disposed || revision !== movement) return;
    previousId = items[selected]?.id;
    teleported = true; selected = next;
    if (notify) onbrowse(items[next]!);
    await wait(600);
    if (disposed || revision !== movement) return;
    wrapped = []; teleported = false; previousId = undefined; transitioning = false;
    if (nextMedia) void retireExcept(nextMedia, revision);
  }
  function choose(item: CatalogItem) { if (previewOnly || transitioning || busy || loading || catalogPreparing) return; pauseVideos(); onbegin(item); }
  function keyboard(event: KeyboardEvent) {
    if (loading || busy || event.target instanceof HTMLVideoElement || !(event.target instanceof HTMLElement)) return;
    if (event.target.closest('input,textarea,select,video')) return;
    if (['ArrowLeft', 'ArrowRight'].includes(event.key)) { event.preventDefault(); void select(requested + (event.key === 'ArrowLeft' ? -1 : 1)); }
  }
</script>
<svelte:window onkeydown={keyboard}/>
<svelte:document onvisibilitychange={() => { if (document.hidden) pauseVideos(); }}/>
{#snippet logo()}<Wordmark />{/snippet}
{#snippet camera()}<CameraPanel />{/snippet}
{#snippet mediaView(item:CatalogItem, kind:'cover'|'backdrop'|'preview', active:boolean)}
  {#if kind === 'preview' && item.previewId}
    <ProtectedMedia slotId={item.id} mediaId={item.previewId} {installationKey} publicCatalog={previewOnly} prepared={source(item,item.previewId)} video {active}/>
  {:else}
    <ProtectedMedia slotId={item.id} mediaId={item.thumbnailId} {installationKey} publicCatalog={previewOnly} prepared={source(item,item.thumbnailId)} alt={kind === 'backdrop' ? '' : item.description}/>
  {/if}
{/snippet}
<CatalogSurface {items} {selected} {requested} {relative} {wrapped} {teleported} {previousId} {transitioning}
  {busy} loading={loading || catalogPreparing} {loadingCovers} {error} {previewOnly} bind:gallery {select} {choose} {onback} {onrefresh}
  {logo} camera={usb ? camera : undefined} media={mediaView} />

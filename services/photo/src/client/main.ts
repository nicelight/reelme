import { mount } from 'svelte';
import './cloud/style.css';

const target = document.getElementById('app')!;
const receive = /^\/photo\/receive\/([^/]+)$/.exec(location.pathname);
const gallery = /^\/photo\/gallery\/([^/]+)$/.exec(location.pathname);
if (location.pathname === '/photobooth') {
  const { default: Booth } = await import('./capture/Booth.svelte');
  mount(Booth, { target });
} else if (receive) {
  const { default: Receive } = await import('./cloud/Receive.svelte');
  mount(Receive, { target, props: { token: receive[1] } });
} else if (gallery) {
  const { default: Gallery } = await import('./cloud/Gallery.svelte');
  mount(Gallery, { target, props: { token: gallery[1] } });
} else {
  const { default: App } = await import('./cloud/App.svelte');
  mount(App, { target });
}

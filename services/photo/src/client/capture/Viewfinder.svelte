<script lang="ts">
  import type { BoothUsb } from '../../../../../packages/canon-webusb/booth-usb.svelte';
  import { onMount } from 'svelte';
  let { camera, rotate }: { camera: BoothUsb; rotate: boolean } = $props();
  let canvas: HTMLCanvasElement;
  onMount(() => {
    const controller = new AbortController();
    const {signal} = controller;
    async function live() {
      const context = canvas.getContext('2d');
      if (!context) return;
      while (!signal.aborted) {
        if (!document.hidden) {
          const jpeg = await camera.preview(signal);
          if (signal.aborted) return;
          const frame = await createImageBitmap(jpeg);
          try {
            if (signal.aborted) return;
            if (canvas.width !== frame.width || canvas.height !== frame.height) {
              canvas.width = frame.width;
              canvas.height = frame.height;
            }
            context.drawImage(frame, 0, 0);
          } finally { frame.close(); }
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    void live().catch(() => { if (!signal.aborted && camera.state === 'ready') void camera.release('Не удалось прочитать изображение с камеры.'); });
    return () => controller.abort();
  });
</script>

<canvas bind:this={canvas} class:rotate aria-label="Изображение с камеры"></canvas>
<style>
  canvas { width:100%; height:100%; object-fit:contain; transform:scaleX(-1); }
  canvas.rotate { transform:rotate(180deg) scaleX(-1); }
</style>

<script lang="ts">
  import type { BoothUsb } from '../../../../../packages/canon-webusb/booth-usb.svelte';

  let { camera, showBattery = false, disabled = false, onopen }: {
    camera: BoothUsb; showBattery?: boolean; disabled?: boolean; onopen?: () => void;
  } = $props();
  let dialog: HTMLDialogElement;
  const label = $derived(camera.state === 'ready' ? 'Canon OK' : camera.state === 'connecting' ? 'Подключение…' : camera.state === 'closing' ? 'Отключение…' : 'Камера не подключена');
</script>

<div class="camera-tools">
  {#if showBattery && camera.battery && camera.state === 'ready'}<span class="battery">Заряд · {camera.battery}</span>{/if}
  <button {disabled} class="state" aria-haspopup="dialog" onclick={() => { onopen?.(); dialog.showModal(); }}>{label}</button>
</div>
<dialog bind:this={dialog} aria-labelledby="photo-camera-title">
  <h2 id="photo-camera-title">Камера Canon · WebUSB</h2>
  <p role="status">{camera.support || (camera.state === 'connecting' ? camera.stage : label)}</p>
  {#if camera.detail}<p role="alert">{camera.detail}</p>{/if}
  {#if !camera.support && camera.state === 'idle'}<p>В Windows нужен драйвер WinUSB. Закройте программы, использующие камеру.</p>{/if}
  {#if camera.battery && camera.state === 'ready'}<p>Заряд камеры · {camera.battery}</p>{/if}
  {#if camera.attempt}<small>Код подключения · {camera.attempt.slice(0,8)}</small>{/if}
  <div class="dialog-actions">
    {#if camera.state === 'idle'}<button disabled={!!camera.support} onclick={() => camera.connect()}>Выбрать камеру</button>
    {:else}<button disabled={camera.state === 'closing'} onclick={() => void camera.release()}>Освободить USB-порт</button>{/if}
    <button onclick={() => dialog.close()}>Закрыть</button>
  </div>
</dialog>

<style>
  .camera-tools,.dialog-actions {display:flex;align-items:center;flex-wrap:wrap;gap:.65rem}
  .state,dialog button {background:#291b2a;border:1px solid #80637a;border-radius:8px;color:#fff4fb;min-height:42px;padding:.5rem .85rem;font:600 .9rem/1.3 Manrope,sans-serif}
  .battery {color:#f4dfef;font-size:.9rem;font-variant-numeric:tabular-nums}
  dialog {position:fixed;inset:0;margin:auto;width:min(92vw,420px);padding:24px;background:#1d1423;color:#fff4fb;border:1px solid #80637a;border-radius:16px}
  dialog::backdrop {background:#100b13c9}
  dialog h2 {margin:0 0 .85rem;font-size:1.3rem}dialog p {margin:.5rem 0}.dialog-actions {margin-top:1.4rem}
</style>

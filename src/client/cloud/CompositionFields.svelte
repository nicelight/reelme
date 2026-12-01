<script lang="ts">
  import type { Composition } from '../../shared/scenarios';
  import MediaField from './MediaField.svelte';

  let { composition = $bindable(), onBusy, onError }: {
    composition: Composition; onBusy: (busy: boolean) => void; onError: (value: unknown) => void;
  } = $props();
  const parts = [
    { key: 'intro', label: 'Вступление' },
    { key: 'middle', label: 'Основной фрагмент' },
    { key: 'outro', label: 'Завершение' },
  ] as const;
</script>

<MediaField label="Завершение" kind="video" mp4Only optional id={composition.outroId} hint="Воспроизводится после обработанного фрагмента." onUploaded={media => composition.outroId = media.id} onRemove={() => composition.outroId = undefined} {onBusy} {onError} />
<section>
  <MediaField label="Водяной знак" kind="image" optional id={composition.watermarkId} hint="Изображение в углу готового ролика. Для прозрачного фона подойдёт PNG." onUploaded={media => composition.watermarkId = media.id} onRemove={() => composition.watermarkId = undefined} {onBusy} {onError} />
  {#if composition.watermarkId}
    <div class="parameter-grid">
      <div><label for="watermark-corner">Угол</label>
        <select id="watermark-corner" bind:value={composition.corner}>
          <option value="top-left">Слева вверху</option><option value="top-right">Справа вверху</option>
          <option value="bottom-left">Слева внизу</option><option value="bottom-right">Справа внизу</option>
        </select>
      </div>
      <div><label for="watermark-height">Высота знака, % от высоты видео</label><input id="watermark-height" type="number" min="1" max="100" step="any" value={composition.watermarkHeightPercent ?? 10} oninput={event => composition.watermarkHeightPercent = event.currentTarget.valueAsNumber} /></div>
      <div><label for="watermark-margin">Отступ от краёв, px</label><input id="watermark-margin" type="number" min="0" max="4096" step="1" bind:value={composition.margin} /></div>
      <div><label for="watermark-opacity">Непрозрачность, %</label><input id="watermark-opacity" type="number" min="0" max="100" step="1" bind:value={composition.opacity} /></div>
    </div>
  {/if}
</section>
<section>
  <MediaField label="Фоновая музыка" kind="audio" optional id={composition.musicId} hint="MP3 или WAV. Дорожка начинается с первого фрагмента и повторяется до конца ролика." onUploaded={media => composition.musicId = media.id} onRemove={() => composition.musicId = undefined} {onBusy} {onError} />
  {#if composition.musicId}
    <h4>Громкость фоновой музыки</h4>
    <div class="parameter-grid">
      {#each parts as part}
        {#if part.key === 'middle' || (part.key === 'intro' ? composition.introId : composition.outroId)}
          <div><label for={'music-' + part.key}>{part.label}, %</label><input id={'music-' + part.key} type="number" min="0" max="100" step="1" bind:value={composition.volumes[part.key]} /></div>
        {/if}
      {/each}
    </div>
  {/if}
</section>

<style>
  h4 { margin-top:20px; }
</style>

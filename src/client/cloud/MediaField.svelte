<script lang="ts">
  /** Module contract: uploads a new immutable material and previews protected
   * media. Replacing/removing a selection never deletes an existing file.
   * Source: docs/slot-setup/matrix.md. Each test position uploads its own material. */
  import ServerUploadStatus from './ServerUploadStatus.svelte';
  import FileButton from './FileButton.svelte';
  import { reportEditorIssues } from './editor-feedback';
  import { api, ApiError, mediaUrl } from './api';
  import { MAX_PHOTO_BYTES } from '../../shared/capture';
  import { MAX_VIDEO_UPLOAD_MB, MAX_VIDEO_UPLOAD_BYTES, videoUploadLimitMessage, type Media } from '../../shared/scenarios';
  let { label, buttonLabel, kind, id, hint = '', optional = false, jpegOnly = false, mp4Only = false, onUploaded, onRemove, onError, onBusy }: {
    label: string; buttonLabel?: string; kind: Media['kind']; id?: string; hint?: string; optional?: boolean; jpegOnly?: boolean; mp4Only?: boolean;
    onUploaded: (media: Media) => void; onRemove?: () => void;
    onError: (error: unknown) => void; onBusy: (busy: boolean) => void;
  } = $props();
  let uploading = $state(false);
  let uploadError = $state('');
  const inEditor = reportEditorIssues(() => [uploadError ? `${label} — ${uploadError}` : undefined]);
  const inputId = $props.id();
  const accept = $derived(jpegOnly ? 'image/jpeg,.jpg,.jpeg' : kind === 'image' ? 'image/jpeg,image/png,image/webp' : kind === 'audio' ? 'audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav' : mp4Only ? 'video/mp4,.mp4' : 'video/mp4,video/quicktime,.mov');
  const uploadHint = $derived(kind === 'image' && !jpegOnly
    ? `${hint ? `${hint} ` : ''}JPEG, PNG или WebP.`
    : kind === 'video' ? `${hint} До ${MAX_VIDEO_UPLOAD_MB} МБ.`.trim() : hint);
  async function upload(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    uploadError = '';
    if (kind === 'video' && file.size > MAX_VIDEO_UPLOAD_BYTES) {
      uploadError = videoUploadLimitMessage; input.value = ''; return;
    }
    uploading = true; onBusy(true);
    try {
      if (jpegOnly && (file.type !== 'image/jpeg' || file.size > MAX_PHOTO_BYTES)) throw new Error('Выберите JPEG до 20 MiB.');
      if (mp4Only && file.type !== 'video/mp4') throw new Error('Выберите видео в формате MP4.');
      const body = new FormData(); body.append('file', file);
      const media = await api<Media>('/admin/slot-media', { method: 'POST', body });
      if (media.kind !== kind) throw new Error(kind === 'image' ? 'Выберите изображение.' : kind === 'audio' ? 'Выберите аудиофайл.' : 'Выберите видео.');
      onUploaded(media);
    } catch (error) {
      if (!inEditor || (error instanceof ApiError && error.status === 401)) onError(error);
      else uploadError = error instanceof Error ? error.message : 'Не удалось загрузить файл.';
    }
    finally { uploading = false; onBusy(false); input.value = ''; }
  }
</script>

<div class="media-field">
  {#if !buttonLabel}<label for={inputId} class="field-label">{label}{#if optional}<span class="optional">необязательно</span>{/if}</label>{/if}
  {#if !buttonLabel && uploadHint}<p class="hint" id={`${inputId}-hint`}>{uploadHint}</p>{/if}
  {#if id && kind === 'audio'}
    <audio src={mediaUrl(id)} controls preload="metadata" aria-label={label}></audio>
  {:else if id}
    <div class:video-preview={kind === 'video'} class="media-preview">
      {#if kind === 'image'}
        <img src={mediaUrl(id)} alt={label} />
      {:else}
        <video src={mediaUrl(id)} controls preload="metadata"><track kind="captions" /></video>
      {/if}
    </div>
  {/if}
  <div class="upload-row">
    {#if buttonLabel}
      <FileButton label={buttonLabel} {accept} disabled={uploading} onchange={upload} />
    {:else}
      <input id={inputId} type="file" {accept} disabled={uploading} onchange={upload} aria-describedby={uploadHint ? `${inputId}-hint` : undefined} aria-label={id ? `Заменить: ${label}` : label} />
    {/if}
    {#if id && onRemove}<button type="button" class="quiet small" onclick={() => { uploadError = ''; onRemove?.(); }} disabled={uploading}>Убрать</button>{/if}
  </div>
  {#if uploading}<ServerUploadStatus />{/if}
  {#if uploadError}<p class="error" role={inEditor ? undefined : 'alert'}>{uploadError}</p>{/if}
</div>

<style>
  audio { display:block; max-width:100%; margin:12px 0; }
</style>

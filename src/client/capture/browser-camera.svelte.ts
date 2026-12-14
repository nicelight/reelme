import { MAX_PHOTO_BYTES } from '../../shared/capture';
import { CameraError, pause } from './camera-frame';

function connectionError(cause: unknown) {
  if (cause instanceof CameraError) return cause.message;
  if (cause instanceof DOMException) {
    switch (cause.name) {
      case 'NotAllowedError': return 'Разрешите доступ к камере в настройках сайта и системы, затем повторите.';
      case 'NotFoundError':
      case 'OverconstrainedError': return 'Камера не найдена. Проверьте подключение и повторите.';
      case 'NotReadableError': return 'Камера недоступна. Закройте другие приложения, использующие камеру, и повторите.';
    }
  }
  return 'Не удалось включить камеру. Проверьте подключение и повторите.';
}

function hasFrame(video: HTMLVideoElement) {
  return !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0;
}

/** One session owns the video element and stream. Only a user gesture calls connect. */
export class BrowserCamera {
  video?: HTMLVideoElement;
  state = $state<'idle' | 'connecting' | 'ready'>('idle');
  error = $state('');
  mirrored = $state(false);
  devices = $state.raw<MediaDeviceInfo[]>([]);
  deviceId = $state('');
  private stream?: MediaStream;
  private version = 0;

  stop(message = '') {
    this.version++;
    this.stream?.getTracks().forEach(track => track.stop());
    this.stream = undefined;
    this.devices = [];
    if (this.video) this.video.srcObject = null;
    this.state = 'idle';
    this.error = message;
  }

  async connect(deviceId?: string) {
    const video = this.video;
    if (!video || document.hidden || this.state === 'connecting') return false;
    this.stop();
    const version = this.version;
    this.state = 'connecting';
    try {
      if (!isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new CameraError('Для доступа к камере откройте страницу в Chrome по HTTPS.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'user' } }),
          width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 },
        },
      });
      // A permission prompt may outlive the page, the session or a visibility change.
      if (version !== this.version || document.hidden) {
        if (version === this.version) this.stop();
        stream.getTracks().forEach(track => track.stop());
        return false;
      }
      this.stream = stream;
      const track = stream.getVideoTracks()[0];
      const interrupted = () => {
        if (this.stream === stream) this.stop('Связь с камерой потеряна. Подключите её снова.');
      };
      track.onended = interrupted;
      track.onmute = interrupted;
      const settings = track.getSettings();
      this.mirrored = settings.facingMode === 'user';
      this.deviceId = settings.deviceId ?? '';
      video.srcObject = stream;
      const timeout = window.setTimeout(interrupted, 10000);
      try { await video.play(); } finally { clearTimeout(timeout); }
      if (version !== this.version) return false;
      if (!hasFrame(video) || track.readyState !== 'live' || track.muted) throw new CameraError('Камера не передаёт изображение. Повторите подключение.');
      this.state = 'ready';
      void navigator.mediaDevices.enumerateDevices().then(devices => {
        if (version === this.version) this.devices = devices.filter(device => device.kind === 'videoinput' && device.deviceId);
      }).catch(() => { /* The default camera works without a device list. */ });
      return true;
    } catch (cause) {
      if (version === this.version) this.stop(connectionError(cause));
      return false;
    }
  }

  async capture(maxEdge: number, signal: AbortSignal) {
    const video = this.video;
    if (this.state !== 'ready' || !video || !hasFrame(video) || !this.stream?.active || document.hidden) {
      this.stop('Нет изображения. Подключите камеру снова.');
      throw new CameraError(this.error);
    }
    const canvas = document.createElement('canvas');
    // Apply the upload limit here so prepareUploadPhoto can reuse these bytes.
    // Without a configured limit, bound canvas memory even for very large sensors.
    const scale = Math.min(1, (maxEdge || 3840) / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new CameraError('Не удалось подготовить снимок.');
    context.imageSmoothingQuality = 'high';
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    // Freeze pixels at shutter time. Even a fast encoder must allow a white paint
    // between animation frames before the confirmation replaces the viewfinder.
    const flash = new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      .then(() => pause(140, signal));
    const [jpeg] = await Promise.all([
      new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92)), flash,
    ]);
    if (!jpeg || jpeg.type !== 'image/jpeg' || !jpeg.size || jpeg.size > MAX_PHOTO_BYTES) {
      throw new CameraError('Не удалось сохранить JPEG. Повторите снимок.');
    }
    return jpeg;
  }
}

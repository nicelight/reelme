import { getContext } from 'svelte';
import type { DigiCamControl } from './camera';
import type { CaptureDiagnostics } from './capture-diagnostics';
import type { BrowserCamera } from './browser-camera.svelte';
import type { BoothUsb } from './booth-usb.svelte';

export const cameraContext = Symbol('capture camera');
export type BoothCamera = {
  browser?: never;
  session: (diagnostics?: CaptureDiagnostics) => Pick<DigiCamControl, 'startLiveView' | 'preview' | 'capture' | 'hasPendingCapture'>;
  Diagnostics?: typeof CaptureDiagnostics;
  usb?: BoothUsb;
} | { browser: () => BrowserCamera; session?: never; Diagnostics?: never; usb?: never };
export function boothCamera() {
  return getContext<BoothCamera | undefined>(cameraContext);
}

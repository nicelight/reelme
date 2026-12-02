import { defaultCaptureSettings, photoCaptureSettingsSchema, type PhotoCaptureSettings } from '../shared/capture-settings.js';
import type { PhotoContext } from './context.js';

/** Without an admin override the installation still follows its original environment settings. */
export function readCaptureSettings({ db, config }: PhotoContext): PhotoCaptureSettings {
  const row = db.prepare<[], { settings: string }>('SELECT settings FROM capture_settings WHERE id=1').get();
  return row ? JSON.parse(row.settings) : { ...defaultCaptureSettings, ...config.captureSettings };
}

export function registerCaptureSettings(ctx: PhotoContext) {
  const options = { preHandler: ctx.admin };
  const path = '/api/admin/capture-settings';
  ctx.app.get(path, options, async () => readCaptureSettings(ctx));
  ctx.app.put(path, options, async req => {
    const settings = photoCaptureSettingsSchema.parse(req.body);
    ctx.db.prepare(`INSERT INTO capture_settings (id,settings) VALUES (1,?)
      ON CONFLICT(id) DO UPDATE SET settings=excluded.settings`).run(JSON.stringify(settings));
    return settings;
  });
}

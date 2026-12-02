import { z } from 'zod';

const seconds = z.int().min(1).max(60);
export const photoCaptureSettingsSchema = z.strictObject({
  photoMaxEdge: z.literal([0, 1024, 2048]),
  rotateWebUsb180: z.boolean(),
  startMode: z.enum(['manual', 'automatic']),
  countdownSeconds: seconds,
  receiptSeconds: seconds,
});
export type PhotoCaptureSettings = z.infer<typeof photoCaptureSettingsSchema>;
export const defaultCaptureSettings: PhotoCaptureSettings = {
  photoMaxEdge: 0, rotateWebUsb180: false, startMode: 'manual', countdownSeconds: 5, receiptSeconds: 5,
};

/** Photo slot contract shared by the editor and its API. Model options come from
 * the same list on both sides. A saved prompt retains the author's whitespace. */
import { z } from 'zod';

export const MUSE_MODEL = 'meta/muse-image/edit';
export interface ModelDefinition {
  id: string;
  operation: string;
  aspectRatios: readonly string[];
}
export const photoModels: readonly ModelDefinition[] = [{
  id: MUSE_MODEL,
  operation: 'image_edit',
  aspectRatios: ['auto', '21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16', '9:21'],
}];

const nonemptyText = z.string().refine(value => value.trim().length > 0);
const materialId = z.uuid().nullable();
export const slotConfigSchema = z.strictObject({
  description: nonemptyText,
  visible: z.boolean(),
  mode: z.literal('PHOTO'),
  model: z.string(),
  operation: z.string(),
  prompt: nonemptyText,
  parameters: z.strictObject({ aspect_ratio: z.string() }),
  coverId: materialId,
  referenceId: materialId,
  testPhotoId: materialId,
}).superRefine((slot, issue) => {
  const model = photoModels.find(item => item.id === slot.model);
  if (!model || slot.operation !== model.operation || !model.aspectRatios.includes(slot.parameters.aspect_ratio)) {
    issue.addIssue({ code: 'custom', message: 'Недопустимые настройки модели' });
  }
  if (slot.visible && !slot.coverId) {
    issue.addIssue({ code: 'custom', message: 'Опубликованному слоту нужна обложка' });
  }
});

export type SlotConfig = z.infer<typeof slotConfigSchema>;
export type PhotoSlot = SlotConfig & { id: string };

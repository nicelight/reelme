/** Photo slot contract shared by the editor and its API. Model options come from
 * the same list on both sides. A saved prompt retains the author's whitespace. */
import { z } from 'zod';

import { photoModels, promptTooLong, referenceRequired, TURBOTEXT_MODEL, TURBOTEXT_FIELDS, TURBOTEXT_REFERENCE_FIELD } from './models.js';
export * from './models.js';

const nonemptyText = z.string().refine(value => value.trim().length > 0);
const materialId = z.uuid().nullable();
export const slotConfigSchema = z.strictObject({
  description: nonemptyText,
  visible: z.boolean(),
  mode: z.literal('PHOTO'),
  model: z.string(),
  operation: z.string(),
  prompt: nonemptyText,
  parameters: z.strictObject({
    aspect_ratio: z.string().optional(), image_size: z.string().optional(),
    strength: z.int().min(0).max(80).optional(), scale: z.number().min(0.1).max(20).optional(),
    seed: z.int().min(1).max(10_000_000_000).optional(), user_id: z.int().optional(),
    negative_prompt: nonemptyText.refine(value => (value.match(/\S+/gu)?.length ?? 0) <= 80).optional(),
    original_language: nonemptyText.optional(), form_field: z.literal(TURBOTEXT_REFERENCE_FIELD).optional(),
  }),
  coverId: materialId,
  referenceId: materialId,
  testPhotoId: materialId,
}).superRefine((slot, issue) => {
  const model = photoModels.find(item => item.id === slot.model);
  const { aspect_ratio: ratio, image_size: size } = slot.parameters;
  if (!model || !(model.operations ?? [model.operation]).includes(slot.operation)) {
    issue.addIssue({ code: 'custom', message: 'Недопустимые настройки модели' });
  }
  if (slot.model === TURBOTEXT_MODEL) {
    if (ratio !== undefined || size !== undefined || Boolean(slot.referenceId) !== Boolean(slot.parameters.form_field)) {
      issue.addIssue({ code: 'custom', path: ['parameters'], message: 'Проверьте параметры TurboText и привязку референса' });
    }
  } else {
    const allowedSizes = ratio === 'auto' ? undefined : model?.imageSizes;
    if (!ratio || !model?.aspectRatios.includes(ratio) ||
        (allowedSizes ? !size || !allowedSizes.includes(size) : size !== undefined) ||
        TURBOTEXT_FIELDS.some(field => slot.parameters[field] !== undefined)) {
      issue.addIssue({ code: 'custom', path: ['parameters'], message: 'Недопустимые параметры модели' });
    }
  }
  if (referenceRequired(slot.model, slot.operation) && !slot.referenceId) {
    issue.addIssue({ code: 'custom', path: ['referenceId'], message: 'Для этой операции нужен референс' });
  }
  if (promptTooLong(model, slot.prompt)) {
    issue.addIssue({ code: 'custom', path: ['prompt'], message: 'Промпт превышает ограничение модели' });
  }
  if (slot.visible && !slot.coverId) {
    issue.addIssue({ code: 'custom', message: 'Опубликованному слоту нужна обложка' });
  }
});

export type SlotConfig = z.infer<typeof slotConfigSchema>;
export type PhotoSlot = SlotConfig & { id: string };

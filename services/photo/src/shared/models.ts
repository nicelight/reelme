/** Model capabilities for Photo callers and the fal transport. No schema runtime is needed in the editor. */
export const MUSE_MODEL = 'meta/muse-image/edit';
export const GROK_MODEL = 'xai/grok-imagine-image/v2.0/edit';
export const FLUX_MODEL = 'blackforestlabs/flux-3/edit-image';
export const GEMINI_25_MODEL = 'gemini-2.5-flash-image';
export const GEMINI_3_MODEL = 'gemini-3-pro-image-preview';
export const GPT_IMAGE_MODEL = 'gpt-image-1.5';
export const TURBOTEXT_MODEL = 'turbotext';
export const TURBOTEXT_REFERENCE_FIELD = 'url_image_target' as const;
export const TURBOTEXT_FIELDS = ['strength','scale','negative_prompt','user_id','seed','original_language','form_field'] as const;
export const GPT_SIZE_BY_ASPECT: Readonly<Record<string,string | undefined>> = {
  '1:1': '1024x1024', '2:3': '1024x1536', '3:2': '1536x1024',
};
export const FLUX_MIN_INPUT_SIDE = 256;
export const GROK_PROMPT_LIMIT = 8_000;
export interface ModelDefinition {
  id: string;
  label: string;
  operation: string;
  operations?: readonly string[];
  imageSizes?: readonly string[];
  aspectRatios: readonly string[];
  minInputSide?: number;
  maxPromptChars?: number;
}
const falModels: readonly ModelDefinition[] = [
  {
    id: MUSE_MODEL, label: 'Muse Image', operation: 'image_edit',
    aspectRatios: ['auto', '21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16', '9:21'],
  },
  {
    id: GROK_MODEL, label: 'Grok Imagine Image 2.0', operation: 'image_edit', maxPromptChars: GROK_PROMPT_LIMIT,
    aspectRatios: ['auto', '2:1', '20:9', '19.5:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16', '9:19.5', '9:20', '1:2', '21:9', '5:2'],
  },
  {
    id: FLUX_MODEL, label: 'FLUX 3 Image', operation: 'image_edit', minInputSide: FLUX_MIN_INPUT_SIDE,
    aspectRatios: ['auto', '21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2'],
  },
];
const geminiRatios = ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
export const photoModels: readonly ModelDefinition[] = [
  ...falModels,
  {
    id: GEMINI_25_MODEL, label: 'Gemini 2.5 Flash Image', operation: 'image_edit',
    operations: ['image_edit', 'style_transfer', 'identity_transfer'], aspectRatios: geminiRatios,
  },
  {
    id: GEMINI_3_MODEL, label: 'Gemini 3 Pro Image Preview', operation: 'image_edit',
    aspectRatios: geminiRatios, imageSizes: ['1K', '2K', '4K'],
  },
  {
    id: GPT_IMAGE_MODEL, label: 'GPT Image 1.5', operation: 'image_edit',
    aspectRatios: ['auto', ...Object.keys(GPT_SIZE_BY_ASPECT)],
  },
  { id: TURBOTEXT_MODEL, label: 'TurboText Image2Image', operation: 'image2image', aspectRatios: [] },
];

export function referenceRequired(model: string, operation: string) {
  return model === GEMINI_25_MODEL && (operation === 'style_transfer' || operation === 'identity_transfer');
}

export function isFalModel(id: string) {
  return falModels.some(model => model.id === id);
}

// PhotoChanger measures Unicode code points, including authored whitespace.
export function promptTooLong(model: ModelDefinition | undefined, prompt: string) {
  return model?.maxPromptChars !== undefined && Array.from(prompt).length > model.maxPromptChars;
}

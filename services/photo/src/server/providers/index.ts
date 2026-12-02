import {GEMINI_25_MODEL, GEMINI_3_MODEL, GPT_IMAGE_MODEL, TURBOTEXT_MODEL, isFalModel} from '../../shared/models.js';
import {createDirectProvider} from './direct.js';
import {createTurboTextProvider} from './turbotext.js';
import {createFalProvider} from './fal.js';
import {ProviderFailure, type PhotoProvider} from './types.js';

export function createPhotoProvider(model: string, transport: typeof fetch = fetch): PhotoProvider {
  if (model === TURBOTEXT_MODEL) return createTurboTextProvider(process.env.PHOTO_TURBOTEXT_API_KEY,transport);
  if (isFalModel(model)) return createFalProvider(model,process.env.PHOTO_FAL_KEY,transport);
  if (model === GEMINI_25_MODEL || model === GEMINI_3_MODEL) return createDirectProvider(model,process.env.PHOTO_GEMINI_API_KEY,transport);
  if (model === GPT_IMAGE_MODEL) return createDirectProvider(model,process.env.PHOTO_OPENAI_API_KEY,transport);
  throw new ProviderFailure('UNSUPPORTED_MODEL');
}

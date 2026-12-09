import { storedAnswerModels, isStoredAnswerModel, type AnswerDefaultsEnv } from '../../supabase/functions/_shared/answer-models.ts';
import { anthropic, ModelConfigurationError, openai, type SelectAnswerEngine } from './answer.ts';
import { gemini } from './gemini.ts';
import type { OriginalReader } from './workbooks.ts';

export interface ModelEnv extends AnswerDefaultsEnv {
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  PROMPT_CACHE_TTL?: string;
}

export function answerEngines(env: ModelEnv, storage: OriginalReader): SelectAnswerEngine {
  return (model, savedProvider) => {
    if (!model || model === 'default') throw new ModelConfigurationError('invalid_answer_model');
    const provider = savedProvider ?? (isStoredAnswerModel(model) ? storedAnswerModels[model].provider : undefined);
    if (provider === 'google') {
      const key = env.GEMINI_API_KEY?.trim();
      if (!key) throw new ModelConfigurationError('GEMINI_API_KEY_missing');
      return { model, generate: gemini(key, storage) };
    }
    if (provider === 'anthropic') {
      const key = env.ANTHROPIC_API_KEY?.trim();
      if (!key) throw new ModelConfigurationError('ANTHROPIC_API_KEY_missing');
      return { model, generate: anthropic(key, storage) };
    }
    if (provider !== 'openai') throw new ModelConfigurationError('invalid_answer_provider');
    const key = env.OPENAI_API_KEY?.trim();
    if (!key) throw new ModelConfigurationError('OPENAI_API_KEY_missing');
    return { model, generate: openai(key, env.PROMPT_CACHE_TTL, storage) };
  };
}

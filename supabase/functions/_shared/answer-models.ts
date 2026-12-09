export const answerModels = {
  'gpt-6.2-sol': { label: 'Sol 6.2', provider: 'openai' },
  'gpt-6.2-astra': { label: 'Astra 6.2', provider: 'openai' },
  'gpt-6.1-terra': { label: 'GPT-6.1 Terra', provider: 'openai' },
  'claude-opus-5-5': { label: 'Opus 5.5', provider: 'anthropic' },
  'gemini-4-neon': { label: 'Gemini 4 Neon', provider: 'google' },
} as const;

// Stored bot settings and queued turns can still name a retired model.
export const storedAnswerModels = {
  ...answerModels,
  'gpt-6-luna': { label: 'GPT-6 Luna', provider: 'openai' },
  'claude-sonnet-5-5': { label: 'Sonnet 5.5', provider: 'anthropic' },
  'gemini-4-hydrogen': { label: 'Gemini 4 Hydrogen', provider: 'google' },
} as const;

export type AnswerModel = keyof typeof answerModels;
export type AnswerModelSetting = 'default' | AnswerModel;
export type RetryModelSetting = 'none' | AnswerModel;
export const defaultAnswerModel = 'gpt-6.1-terra';
export interface AnswerRoute {
  model: string;
  provider: string;
}
export interface AnswerDefaultsEnv {
  ANSWER_MODEL?: string;
  ANSWER_PROVIDER?: string;
  HIGH_MODEL?: string;
  HIGH_PROVIDER?: string;
}

export function serverAnswerDefault(env: AnswerDefaultsEnv, legacyAnthropicOnly = false): AnswerRoute {
  const model = env.ANSWER_MODEL?.trim() || env.HIGH_MODEL?.trim() || defaultAnswerModel;
  let provider = env.ANSWER_PROVIDER?.trim() || env.HIGH_PROVIDER?.trim();
  if (!provider) {
    if (model.startsWith('gemini-')) provider = 'google';
    else if (model.startsWith('claude') || (legacyAnthropicOnly && !model.startsWith('gpt-'))) provider = 'anthropic';
    else provider = 'openai';
  }
  return { model, provider };
}

export function isAnswerModel(value: unknown): value is AnswerModel {
  return typeof value === 'string' && Object.hasOwn(answerModels, value);
}

export function isStoredAnswerModel(value: unknown): value is keyof typeof storedAnswerModels {
  return typeof value === 'string' && Object.hasOwn(storedAnswerModels, value);
}

export function isAnswerModelSetting(value: unknown): value is AnswerModelSetting {
  return value === 'default' || isAnswerModel(value);
}

export function isRetryModelSetting(value: unknown): value is RetryModelSetting {
  return value === 'none' || isAnswerModel(value);
}

export type Language = 'ja' | 'en';
export type LanguageSetting = Language | 'auto';

export function isLanguage(value: unknown): value is Language {
  return value === 'ja' || value === 'en';
}

export function isLanguageSetting(value: unknown): value is LanguageSetting {
  return isLanguage(value) || value === 'auto';
}

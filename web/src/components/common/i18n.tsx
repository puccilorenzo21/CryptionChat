import React, { createContext, useContext, useMemo } from 'react';
import type { LanguageCode } from '../../types';
import { t as translateKey, type TranslationKey, type TranslationVars } from '../../i18n/strings';

export interface I18nContextValue {
  lang: LanguageCode;
  it: boolean;
  t: (key: TranslationKey, vars?: TranslationVars) => string;
  /** Concise inline fallback for short web-only labels not in Android strings.xml. */
  l: (en: string, it: string) => string;
}

const defaultValue: I18nContextValue = {
  lang: 'en',
  it: false,
  t: (key, vars) => translateKey('en', key, vars),
  l: (en) => en,
};

const I18nContext = createContext<I18nContextValue>(defaultValue);

export const I18nProvider: React.FC<{ lang: LanguageCode; children: React.ReactNode }> = ({ lang, children }) => {
  const value = useMemo<I18nContextValue>(
    () => ({
      lang,
      it: lang === 'it',
      t: (key, vars) => translateKey(lang, key, vars),
      l: (en, itText) => (lang === 'it' ? itText : en),
    }),
    [lang],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

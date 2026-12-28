import i18next, { type BackendModule, type i18n as I18n, type ReadCallback } from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { initReactI18next } from 'react-i18next';
import { CORE_NAMESPACES, LANGUAGES } from './core';

export * from './core';


const loaders = import.meta.glob<{ default: Record<string, unknown> }>('../locales/*/*.json');

const lazyBackend: BackendModule = {
  type: 'backend',
  init() {},
  read(language: string, namespace: string, callback: ReadCallback) {
    const load = loaders[`../locales/${language}/${namespace}.json`];
    if (!load) {
      callback(null, {});
      return;
    }
    load()
      .then((m) => callback(null, m.default as never))
      .catch((err: unknown) => callback(err as Error, false));
  },
};

export function createI18n(options: { storageKey: string; debug?: boolean }): I18n {
  const instance = i18next.createInstance();
  void instance
    .use(lazyBackend)
    .use(LanguageDetector)
    .use(initReactI18next)
    .init({
      supportedLngs: LANGUAGES.map((l) => l.code),
      // Tulu readers use Kannada script; until a native Tulu translation is supplied, fall back to Kannada, then English.
      fallbackLng: { tcy: ['kn', 'en'], default: ['en'] },
      ns: [...CORE_NAMESPACES],
      defaultNS: 'common',
      fallbackNS: 'common',
      load: 'languageOnly',
      debug: options.debug ?? false,
      interpolation: { escapeValue: false },
      returnNull: false,
      detection: {
        order: ['localStorage', 'navigator'],
        lookupLocalStorage: options.storageKey,
        caches: ['localStorage'],
        // Browsers report regional tags (en-IN, kn-IN); the app works with language codes only.
        convertDetectedLanguage: (lng: string) => lng.split('-')[0] ?? lng,
      },
      react: { useSuspense: true },
    });
  instance.on('languageChanged', (lng) => {
    document.documentElement.lang = lng;
  });
  return instance;
}


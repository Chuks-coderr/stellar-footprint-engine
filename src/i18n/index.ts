import { en } from "./en";
import { es } from "./es";
import { fr } from "./fr";

export type TranslationKey = keyof typeof en;
export type Translations = Record<TranslationKey, string>;

export const locales: Record<string, Partial<Translations>> = {
  en,
  es,
  fr,
};

/**
 * Resolve the best matching locale from an Accept-Language header value.
 * Parses RFC 9110 q= weights, drops q=0 entries, sorts by weight descending,
 * and falls back to "en".
 */
export function resolveLocale(acceptLanguage?: string): string {
  if (!acceptLanguage) return "en";

  const entries: Array<{ lang: string; q: number; index: number }> = [];

  acceptLanguage.split(",").forEach((part, index) => {
    const segments = part.split(";");
    const rawTag = segments[0]?.trim();
    if (!rawTag) return;

    const lang = rawTag.split("-")[0].toLowerCase();
    if (!lang) return;

    let q = 1.0;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim();
      const match = /^q\s*=\s*(.+)$/i.exec(param);
      if (match) {
        const parsed = Number.parseFloat(match[1].trim());
        if (Number.isFinite(parsed)) {
          q = Math.min(1, Math.max(0, parsed));
        }
        break;
      }
    }

    if (q === 0) return;

    entries.push({ lang, q, index });
  });

  entries.sort((a, b) => (b.q - a.q) || (a.index - b.index));

  for (const entry of entries) {
    if (locales[entry.lang]) return entry.lang;
  }

  return "en";
}

/**
 * Return translations for the resolved Accept-Language locale,
 * falling back to English for any missing keys.
 */
export function getTranslations(acceptLanguage?: string): Translations {
  const locale = locales[resolveLocale(acceptLanguage)];
  if (!locale || locale === en) return en;

  const resolved: Record<string, string> = { ...en };
  for (const [key, value] of Object.entries(locale)) {
    if (typeof value === "string" && value.length > 0) {
      resolved[key] = value;
    }
  }
  return resolved as Translations;
}
import { SUPPORTED_LOCALES, localeSchema } from "@openagentinbox/shared";
import type { Locale } from "@openagentinbox/shared";
import { createInstance } from "i18next";
import { resources } from "./resources";

export { SUPPORTED_LOCALES, resources };
export type { Locale };

export const LOCALE_COOKIE_NAME = "oai_locale";

export function matchLocale(value: string): Locale | undefined {
  const languageTag = value.trim().toLowerCase();
  const [language, ...subtags] = languageTag.split("-");
  if (language === "zh") {
    if (subtags.includes("hant")) return "zh-TW";
    if (subtags.includes("hans")) return "zh-CN";
    return subtags.some((tag) => ["tw", "hk", "mo"].includes(tag)) ? "zh-TW" : "zh-CN";
  }
  if (language === "en" || language === "ja" || language === "es") return language;
}

export function acceptLanguageLocale(header: string): Locale | undefined {
  const ranked = header.split(",").map((entry) => {
    const [language = "", ...parameters] = entry.split(";");
    const quality = parameters.find((parameter) => /^\s*q\s*=/i.test(parameter))?.split("=")[1];
    return { locale: matchLocale(language), quality: quality === undefined ? 1 : Number(quality.trim()) };
  }).filter(({ locale, quality }) => locale && quality > 0 && quality <= 1)
    .sort((a, b) => b.quality - a.quality);
  return ranked[0]?.locale;
}

export function readLocaleCookie(cookieHeader: string): Locale | undefined {
  for (const item of cookieHeader.split(";")) {
    const [name, value] = item.trim().split("=", 2);
    if (name === LOCALE_COOKIE_NAME) return localeSchema.safeParse(value).data;
  }
}

export function localeCookie(locale: Locale | null, { secure = false } = {}): string {
  const value = locale === null ? "" : localeSchema.parse(locale);
  const maxAge = locale === null ? 0 : 31536000;
  return `${LOCALE_COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function resolveLocale({
  profileLocale, cookieHeader = "", acceptLanguage = "",
}: {
  profileLocale?: string | null;
  cookieHeader?: string;
  acceptLanguage?: string;
} = {}): Locale {
  return localeSchema.safeParse(profileLocale).data
    ?? readLocaleCookie(cookieHeader)
    ?? acceptLanguageLocale(acceptLanguage)
    ?? "en";
}

export function browserLocale(): Locale {
  if (typeof navigator === "undefined") return "en";
  const cookie = typeof document === "undefined" ? "" : document.cookie;
  return readLocaleCookie(cookie)
    ?? (navigator.languages?.length ? navigator.languages : [navigator.language])
      .map(matchLocale).find((locale) => locale !== undefined)
    ?? "en";
}

export function createI18n(locale: Locale) {
  const i18n = createInstance();
  // Local resources initialize synchronously. React receives the instance through I18nextProvider.
  void i18n.init({
    initAsync: false,
    resources,
    lng: locale,
    supportedLngs: SUPPORTED_LOCALES,
    fallbackLng: "en",
    load: "currentOnly",
    interpolation: { escapeValue: false },
  });
  return i18n;
}

export function formatDate(
  value: Date | number, locale: Locale, timeZone: string, options: Intl.DateTimeFormatOptions = { dateStyle: "medium" },
): string {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(value);
}

export function formatTime(
  value: Date | number, locale: Locale, timeZone: string, options: Intl.DateTimeFormatOptions = { timeStyle: "short" },
): string {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(value);
}

export function formatNumber(value: number | bigint, locale: Locale, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

export function formatRelativeTime(
  value: number, unit: Intl.RelativeTimeFormatUnit, locale: Locale,
  options: Intl.RelativeTimeFormatOptions = { numeric: "auto" },
): string {
  return new Intl.RelativeTimeFormat(locale, options).format(value, unit);
}

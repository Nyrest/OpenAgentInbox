import type { Locale } from "@openagentinbox/shared";
import { en, type TranslationCatalog } from "./locales/en";
import { es } from "./locales/es";
import { ja } from "./locales/ja";
import { zhCN } from "./locales/zh-CN";
import { zhTW } from "./locales/zh-TW";

export type { TranslationCatalog };

export const resources = {
  en: { translation: en },
  "zh-CN": { translation: zhCN },
  "zh-TW": { translation: zhTW },
  ja: { translation: ja },
  es: { translation: es },
} satisfies Record<Locale, { translation: TranslationCatalog }>;

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: typeof en };
    strictKeyChecks: true;
  }
}

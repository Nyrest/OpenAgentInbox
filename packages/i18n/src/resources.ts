import type { Locale } from "@openagentinbox/shared";

const en = { app: { name: "OpenAgentInbox" } };
const zhCN = { app: { name: "OpenAgentInbox" } } satisfies typeof en;
const zhTW = { app: { name: "OpenAgentInbox" } } satisfies typeof en;
const ja = { app: { name: "OpenAgentInbox" } } satisfies typeof en;
const es = { app: { name: "OpenAgentInbox" } } satisfies typeof en;

export const resources = {
  en: { translation: en },
  "zh-CN": { translation: zhCN },
  "zh-TW": { translation: zhTW },
  ja: { translation: ja },
  es: { translation: es },
} satisfies Record<Locale, { translation: typeof en }>;

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: typeof en };
    strictKeyChecks: true;
  }
}

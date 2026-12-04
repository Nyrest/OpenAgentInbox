import { expect, test } from "bun:test";
import { acceptLanguageLocale, createI18n, formatDate, localeCookie, resolveLocale, SUPPORTED_LOCALES } from "./index";

test("locale preference overrides cookies and weighted language negotiation", () => {
  const cookieHeader = localeCookie("es", { secure: true }).split(";")[0];
  expect(resolveLocale({ profileLocale: "ja", cookieHeader, acceptLanguage: "zh-TW" })).toBe("ja");
  expect(resolveLocale({ cookieHeader, acceptLanguage: "zh-TW" })).toBe("es");
  expect(localeCookie(null, { secure: true })).toBe("oai_locale=; Path=/; Max-Age=0; SameSite=Lax; Secure");
  expect(resolveLocale({ profileLocale: null, cookieHeader: "oai_locale=", acceptLanguage: "zh-TW" })).toBe("zh-TW");
  expect(acceptLanguageLocale("de;q=1,zh-Hant-HK;q=0.8,es-MX;q=0.5")).toBe("zh-TW");
  expect(resolveLocale({ acceptLanguage: "fr,es;q=0" })).toBe("en");
});

test("each SSR request owns its locale and can change it without affecting other requests", async () => {
  const instances = await Promise.all(SUPPORTED_LOCALES.map(createI18n));
  expect(instances.map((instance) => instance.language)).toEqual([...SUPPORTED_LOCALES]);
  await instances[0]?.changeLanguage("ja");
  expect(instances[0]?.t("app.name")).toBe("Open Agent Inbox");
  expect(instances[1]?.language).toBe("zh-CN");
});

test("timezone and language affect formatting independently", () => {
  const instant = Date.UTC(2026, 0, 1, 1);
  expect(formatDate(instant, "en", "UTC")).not.toBe(formatDate(instant, "en", "America/New_York"));
  expect(formatDate(instant, "en", "UTC")).not.toBe(formatDate(instant, "ja", "UTC"));
});

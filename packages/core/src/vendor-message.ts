import { ProviderError, type ProviderDriver } from "@openagentinbox/providers";
import { AppError, MAIL_PROVIDER_FIELD_GROUPS } from "@openagentinbox/shared";

export function connectionSecrets(driver: ProviderDriver, fields: Readonly<Record<string, string>>): string[] {
  return MAIL_PROVIDER_FIELD_GROUPS[driver].flatMap((group) =>
    group.fields.flatMap(({ key, secret }) => secret && fields[key] ? [fields[key]] : []));
}

/** Redact before truncating so a credential crossing the length limit never leaves a visible prefix. */
export function vendorMessage(error: unknown, secrets: readonly string[] = []): string {
  if (!(error instanceof ProviderError || error instanceof AppError)) return "The provider couldn't be reached";
  let message = error.message;
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) {
    if (value) message = message.replaceAll(value, "[redacted]");
  }
  return message
    .replace(/\bBearer\s+(?:\[redacted\]|[a-z\d._~+\/-])+=*/gi, "[redacted]")
    .replace(/\b(?:(?:AKIA|ASIA)[A-Z\d]{16}|re_[A-Za-z\d_-]+|whsec_[A-Za-z\d+/_-]+=*)/g, "[redacted]")
    .replace(/(?<![A-Za-z\d+/_-])(?:[A-Za-z\d+/_-]{40}|[A-Za-z\d+/]{39}=|[A-Za-z\d+/]{38}==)(?![A-Za-z\d+/_-])/g, "[redacted]")
    .slice(0, 300);
}

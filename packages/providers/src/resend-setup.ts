import { ProviderError, requestJson, textField, type ProviderFetch } from "./common";

export type ResendSetupProblem = "rateLimited" | "invalidCredentials" | "permission" | "endpoint" | "invalidResponse" | "vendor";

// Never infer sending access or retry a conflict from a contradictory error envelope.
export function resendErrorName(status: number, body: Record<string, unknown>) {
  return body.statusCode === undefined || body.statusCode === status ? textField(body.name) : undefined;
}

export class ResendSetupError extends ProviderError {
  constructor(readonly problem: ResendSetupProblem, message: string, status?: number, readonly retryMs?: number, readonly vendorName?: string) {
    super(message, !status || problem === "rateLimited" || status >= 500 ? "temporary" : "permanent", status?.toString());
  }
}

function retryDelay(headers: Headers, attempt: number) {
  for (const name of ["retry-after", "ratelimit-reset"]) {
    const value = headers.get(name)?.trim();
    if (value && /^\d+(\.\d+)?$/.test(value)) return Math.max(100, Math.ceil(Number(value) * 1000));
  }
  return 500 * 2 ** attempt;
}

/** Only retry explicit throttling. A timeout on creation or rotation can mean the write succeeded. */
export async function retryResendSetup<T>(run: (attempt: number) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error) {
      if (!(error instanceof ResendSetupError) || error.retryMs === undefined || error.retryMs > 2000 || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, error.retryMs));
    }
  }
}

export function resendSetupRequest(fetcher: ProviderFetch, path: string, apiKey: string, init: RequestInit = {}) {
  return retryResendSetup(attempt => resendSetupAttempt(fetcher, path, apiKey, init, attempt));
}

export function resendSetupAttempt(fetcher: ProviderFetch, path: string, apiKey: string, init: RequestInit, attempt: number) {
  return requestJson(fetcher, "https://api.resend.com" + path, {
    ...init, headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
  }, false, (status, body, headers) => {
    const name = resendErrorName(status, body);
    const message = textField(body.message)?.trim().replaceAll(apiKey, "[redacted]")
      .replace(/whsec_[A-Za-z\d+/_-]+=*/g, "[redacted]") || "Resend rejected the request (HTTP " + status + ")";
    if (status === 429 && (!name || name === "rate_limit_exceeded")) {
      return new ResendSetupError("rateLimited", message, status, retryDelay(headers, attempt));
    }
    if ((status === 401 && name === "restricted_api_key") || name === "invalid_permission") {
      return new ResendSetupError("permission", message, status, undefined, name);
    }
    if (status === 401 || (status === 400 && name === "validation_error" && /api key/i.test(message))
      || (status === 403 && (name === "restricted_api_key" || name === "suspended_api_key"))) {
      return new ResendSetupError("invalidCredentials", message, status);
    }
    if ((status === 400 || status === 422) && /\b(endpoint|url)\b/i.test(message)) {
      return new ResendSetupError("endpoint", message, status);
    }
    return new ResendSetupError("vendor", message, status);
  });
}

/** Resend explicitly distinguishes a valid send-only key from invalid credentials on read endpoints. */
export async function resendKeyAccess(fetcher: ProviderFetch, apiKey: string) {
  try {
    const response = await resendSetupRequest(fetcher, "/domains?limit=1", apiKey);
    if (!Array.isArray(response.data)) throw new ProviderError("Resend returned an invalid domain list", "temporary");
    return "full_access";
  } catch (error) {
    if (error instanceof ResendSetupError && error.responseCode === "401" && error.vendorName === "restricted_api_key") {
      return "sending_access";
    }
    throw error;
  }
}

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { assertSafeExternalUrl, type HostResolver } from "./ssrf";

export type PinnedHttpOptions = {
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  resolveHostname?: HostResolver;
};

export async function pinnedHttpRequest(input: string | URL, options: PinnedHttpOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const { url, lookup } = await assertSafeExternalUrl(input, options.resolveHostname);
  signal.throwIfAborted();
  const connect = url.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = new Headers(options.headers);
  headers.delete("host");
  if (options.body !== undefined) headers.set("content-length", String(Buffer.byteLength(options.body)));
  else headers.delete("content-length");
  return new Promise((resolve, reject) => {
    const request = connect(url, {
      method: options.method, headers: Object.fromEntries(headers), agent: false, lookup, signal,
    }, (response) => {
      response.once("error", reject);
      const status = response.statusCode;
      if (!status || status < 200 || status > 599) {
        response.resume();
        reject(new Error("Invalid HTTP response"));
        return;
      }
      const resultHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) value.forEach((part) => resultHeaders.append(name, part));
        else if (value !== undefined) resultHeaders.set(name, value);
      }
      // Redirects are returned to the caller as statuses. The destination is never followed.
      if (options.maxResponseBytes === 0 || status === 204 || status === 205 || status === 304) {
        resolve(new Response(null, { status, headers: resultHeaders }));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > (options.maxResponseBytes ?? 2 * 1024 * 1024)) {
          response.destroy(new Error("HTTP response size limit exceeded"));
        } else {
          chunks.push(chunk);
        }
      });
      response.once("end", () => resolve(new Response(Buffer.concat(chunks), { status, headers: resultHeaders })));
    });
    request.once("error", reject);
    request.end(options.body);
  });
}

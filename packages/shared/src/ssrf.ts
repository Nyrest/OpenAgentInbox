import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress, LookupOptions } from "node:dns";
import ipaddr from "ipaddr.js";
import { SsrfBlockedError } from "./errors";

export type HostResolver = (hostname: string) => Promise<readonly LookupAddress[]>;

const defaultResolver: HostResolver = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });
const publicIpv6 = ipaddr.IPv6.parse("2000::");
const additionalBlockedIps = new Set(["168.63.129.16"]);

function canonicalHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

function isPublicAddress(address: string, family: number): boolean {
  if (address.includes("%") || !ipaddr.isValid(address)) return false;
  const parsed = ipaddr.parse(address);
  if ((parsed.kind() === "ipv4" ? 4 : 6) !== family) return false;
  const normalized = ipaddr.process(address);
  if (normalized.range() !== "unicast" || additionalBlockedIps.has(normalized.toString())) return false;
  return normalized.kind() === "ipv4" || (normalized as ipaddr.IPv6).match(publicIpv6, 3);
}

export async function resolveAndValidateHostname(
  hostname: string,
  resolve: HostResolver = defaultResolver,
): Promise<readonly Readonly<LookupAddress>[]> {
  hostname = canonicalHostname(hostname);
  let addresses: readonly LookupAddress[];
  if (ipaddr.isValid(hostname)) {
    addresses = [{ address: hostname, family: ipaddr.parse(hostname).kind() === "ipv4" ? 4 : 6 }];
  } else {
    if (
      !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(hostname)
      || /(?:^|\.)(localhost|local|internal|test|invalid|onion|home\.arpa)$/.test(hostname)
    ) throw new SsrfBlockedError();
    try {
      addresses = await resolve(hostname);
    } catch {
      throw new SsrfBlockedError("External hostname could not be resolved");
    }
  }

  if (addresses.length === 0 || addresses.some(({ address, family }) => !isPublicAddress(address, family))) {
    throw new SsrfBlockedError();
  }
  return Object.freeze(addresses.map((address) => Object.freeze({ ...address })));
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

export async function assertSafeExternalUrl(value: string | URL, resolve?: HostResolver) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SsrfBlockedError("Invalid external URL");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new SsrfBlockedError();
  }

  const hostname = canonicalHostname(url.hostname);
  const addresses = await resolveAndValidateHostname(hostname, resolve);
  // Use this lookup for the actual connection, and revalidate each redirect before following it.
  const lookup = (requestedHostname: string, options: LookupOptions, callback: LookupCallback): void => {
    const selected = addresses.filter(({ family }) =>
      canonicalHostname(requestedHostname) === hostname
      && (!options.family || options.family === family || options.family === `IPv${family}`));
    const first = selected[0];
    if (!first) {
      callback(Object.assign(new SsrfBlockedError(), { code: "ssrf_blocked" as const }), "", 0);
    } else if (options.all) {
      callback(null, selected.map((address) => ({ ...address })));
    } else {
      callback(null, first.address, first.family);
    }
  };

  return { url, addresses, lookup };
}

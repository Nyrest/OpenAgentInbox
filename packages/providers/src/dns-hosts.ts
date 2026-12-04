import { Resolver } from "node:dns/promises";

/**
 * Recognizes common DNS hosts from a domain's nameservers so the UI can say where the user
 * edits DNS records. `url` is the vendor's own dashboard; it's null when we only know the name.
 */
const dnsHosts: { id: string; name: string; url: string | null; match: RegExp }[] = [
  { id: "cloudflare", name: "Cloudflare", url: "https://dash.cloudflare.com/", match: /\.ns\.cloudflare\.com$/ },
  { id: "route53", name: "Amazon Route 53", url: "https://console.aws.amazon.com/route53/v2/hostedzones", match: /\.awsdns-\d+\./ },
  { id: "godaddy", name: "GoDaddy", url: "https://dcc.godaddy.com/control/portfolio", match: /\.domaincontrol\.com$/ },
  { id: "namecheap", name: "Namecheap", url: "https://ap.www.namecheap.com/domains/list/", match: /\.registrar-servers\.com$/ },
  { id: "googleCloud", name: "Google Cloud DNS", url: "https://console.cloud.google.com/net-services/dns/zones", match: /^ns-cloud-[a-e]\d\.googledomains\.com$/ },
  { id: "aliyun", name: "Alibaba Cloud DNS", url: "https://dns.console.aliyun.com/", match: /\.(?:hichina|alidns)\.com$/ },
  { id: "dnspod", name: "DNSPod", url: "https://console.dnspod.cn/", match: /\.dnspod\.(?:net|com)$/ },
  { id: "tencentCloud", name: "Tencent Cloud DNS", url: "https://console.cloud.tencent.com/cns", match: /\.dnsv\d\.com$/ },
  { id: "huawei", name: "Huawei Cloud DNS", url: null, match: /\.hwclouds-dns\.(?:com|net)$/ },
  { id: "porkbun", name: "Porkbun", url: "https://porkbun.com/account/domainsSpeedy", match: /\.ns\.porkbun\.com$/ },
  { id: "vercel", name: "Vercel", url: "https://vercel.com/dashboard/domains", match: /\.vercel-dns\.com$/ },
  { id: "digitalocean", name: "DigitalOcean", url: null, match: /^ns\d\.digitalocean\.com$/ },
  { id: "hostinger", name: "Hostinger", url: null, match: /\.dns-parking\.com$/ },
  { id: "azure", name: "Azure DNS", url: null, match: /\.azure-dns\.(?:com|net|org|info)$/ },
  { id: "gandi", name: "Gandi", url: "https://admin.gandi.net/", match: /\.gandi\.net$/ },
  { id: "ionos", name: "IONOS", url: "https://my.ionos.com/", match: /\.ui-dns\.(?:com|de|org|biz)$/ },
  { id: "ovh", name: "OVHcloud", url: "https://www.ovh.com/manager/", match: /\.ovh\.net$/ },
  { id: "hetzner", name: "Hetzner", url: "https://console.hetzner.com/", match: /\.ns\.hetzner\.(?:com|de)$|\.your-server\.de$/ },
  { id: "namecom", name: "Name.com", url: "https://www.name.com/account/domain", match: /\.name\.com$/ },
];

/** Recognizes who currently receives mail for a domain from its MX hosts. */
const mailHosts: { id: string; name: string; match: RegExp }[] = [
  { id: "google", name: "Google Workspace", match: /(?:^|\.)(?:google|googlemail)\.com$/ },
  { id: "microsoft", name: "Microsoft 365", match: /\.mail\.protection\.outlook\.com$/ },
  { id: "cloudflare", name: "Cloudflare Email Routing", match: /\.mx\.cloudflare\.net$/ },
  { id: "ses", name: "Amazon SES", match: /^inbound-smtp\.[a-z\d-]+\.amazonaws\.com$/ },
  { id: "resend", name: "Resend", match: /\.rmta\.net$/ },
  { id: "zoho", name: "Zoho Mail", match: /\.zoho(?:mail)?\.[a-z.]+$/ },
  { id: "icloud", name: "iCloud Mail", match: /\.mail\.icloud\.com$/ },
  { id: "fastmail", name: "Fastmail", match: /\.messagingengine\.com$/ },
  { id: "proton", name: "Proton Mail", match: /\.protonmail\.ch$/ },
  { id: "tencent", name: "Tencent Exmail", match: /(?:^|\.)(?:exmail\.qq|qq)\.com$/ },
  { id: "aliyunMail", name: "Alibaba Mail", match: /(?:^|\.)(?:mxhichina\.com|qiye\.aliyun\.com)$/ },
  { id: "netease", name: "NetEase Mail", match: /(?:^|\.)(?:qiye163mail|163)\.com$/ },
  { id: "yandex", name: "Yandex Mail", match: /\.yandex\.(?:net|ru)$/ },
];

export type DnsHost = { id: string; name: string; url: string | null };
export type MailHost = { id: string; name: string };

const clean = (value: string) => value.trim().toLowerCase().replace(/\.$/, "");

export function detectDnsHost(nameservers: string[]): DnsHost | null {
  const names = nameservers.map(clean);
  for (const host of dnsHosts) {
    if (names.length && names.some((name) => host.match.test(name))) return { id: host.id, name: host.name, url: host.url };
  }
  return null;
}

export function detectMailHost(exchanges: string[]): MailHost | null {
  const names = exchanges.map(clean);
  for (const host of mailHosts) {
    if (names.some((name) => host.match.test(name))) return { id: host.id, name: host.name };
  }
  return null;
}

export type LiveDnsResolver = {
  resolveNs(name: string): Promise<string[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
  resolveCname(name: string): Promise<string[]>;
};

export function createLiveDnsResolver(): LiveDnsResolver {
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  return {
    resolveNs: (name) => resolver.resolveNs(name),
    resolveTxt: (name) => resolver.resolveTxt(name),
    resolveMx: (name) => resolver.resolveMx(name),
    resolveCname: (name) => resolver.resolveCname(name),
  };
}

/** Finds the nameservers that serve a name, walking up to the parent zone when the name itself has none. */
export async function lookupNameservers(resolver: Pick<LiveDnsResolver, "resolveNs">, domain: string): Promise<string[]> {
  const labels = clean(domain).split(".");
  while (labels.length > 1) {
    try {
      const found = await resolver.resolveNs(labels.join("."));
      if (found.length) return found.map(clean);
    } catch {
      // Not a zone apex; try the parent.
    }
    labels.shift();
  }
  return [];
}

import { describe, expect, test } from "bun:test";
import { detectDnsHost, detectMailHost, lookupNameservers, ResendDomainsClient } from "../src";

describe("DNS and mail host detection", () => {
  test("recognizes DNS hosts from nameservers", () => {
    expect(detectDnsHost(["ada.ns.cloudflare.com.", "bob.ns.cloudflare.com"])).toEqual({ id: "cloudflare", name: "Cloudflare", url: "https://dash.cloudflare.com/" });
    expect(detectDnsHost(["ns-12.awsdns-01.org"])?.id).toBe("route53");
    expect(detectDnsHost(["f1g1ns1.dnspod.net"])?.id).toBe("dnspod");
    expect(detectDnsHost(["ns1.digitalocean.com"])).toMatchObject({ id: "digitalocean", url: null });
    expect(detectDnsHost(["ns1.unknown-host.example"])).toBeNull();
    expect(detectDnsHost([])).toBeNull();
  });

  test("recognizes the current mail host from MX records", () => {
    expect(detectMailHost(["ASPMX.L.GOOGLE.COM."])?.id).toBe("google");
    expect(detectMailHost(["acme-com.mail.protection.outlook.com"])?.id).toBe("microsoft");
    expect(detectMailHost(["route1.mx.cloudflare.net"])?.id).toBe("cloudflare");
    expect(detectMailHost(["inbound-smtp.us-east-1.amazonaws.com"])?.id).toBe("ses");
    expect(detectMailHost(["mail.example.org"])).toBeNull();
  });

  test("finds nameservers at the zone apex for subdomains", async () => {
    const asked: string[] = [];
    const found = await lookupNameservers({
      async resolveNs(name) {
        asked.push(name);
        if (name === "example.com") return ["ADA.NS.CLOUDFLARE.COM."];
        throw new Error("ENODATA");
      },
    }, "mail.example.com");
    expect(found).toEqual(["ada.ns.cloudflare.com"]);
    expect(asked).toEqual(["mail.example.com", "example.com"]);
    expect(await lookupNameservers({ async resolveNs() { throw new Error("ENOTFOUND"); } }, "nowhere.example")).toEqual([]);
  });
});

describe("ResendDomainsClient", () => {
  const key = "re_test_key_12345";
  const record = { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "\"p=abc\"", ttl: "Auto", status: "pending" };

  test("finds a domain and returns fully qualified record names", async () => {
    const requests: string[] = [];
    const client = new ResendDomainsClient(key, async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
      if (new URL(input).pathname === "/domains") return Response.json({ data: [{ id: "d_1", name: "Example.com" }] });
      return Response.json({
        id: "d_1", name: "example.com", status: "pending", capabilities: { sending: "enabled", receiving: "enabled" },
        records: [record, { record: "Receiving", name: "@", type: "MX", value: "inbound.example.net", priority: 9 }, { type: "SRV", name: "x", value: "y" }],
      });
    });
    const found = await client.find("EXAMPLE.com.");
    expect(found).toEqual({
      id: "d_1", name: "example.com", status: "pending", sending: true, receiving: true,
      records: [
        { type: "TXT", name: "resend._domainkey.example.com", value: "p=abc", priority: undefined, status: "pending", purpose: "DKIM" },
        { type: "MX", name: "example.com", value: "inbound.example.net", priority: 9, purpose: "Receiving" },
      ],
    });
    expect(requests).toEqual(["GET https://api.resend.com/domains?limit=100", "GET https://api.resend.com/domains/d_1"]);
  });

  test("returns null for unknown domains and creates with the chosen capabilities", async () => {
    let body: unknown;
    const client = new ResendDomainsClient(key, async (input, init) => {
      if (init?.method === "POST") {
        body = JSON.parse(String(init.body));
        return Response.json({ id: "d_2", name: "new.example", status: "not_started", capabilities: { sending: "enabled", receiving: "disabled" }, records: [] });
      }
      return Response.json({ data: [] });
    });
    expect(await client.find("new.example")).toBeNull();
    const created = await client.create("new.example", { sending: true, receiving: false });
    expect(body).toEqual({ name: "new.example", capabilities: { sending: "enabled", receiving: "disabled" } });
    expect(created).toMatchObject({ id: "d_2", sending: true, receiving: false });
    await expect(client.create("not a domain", { sending: true, receiving: false })).rejects.toThrow();
  });
});

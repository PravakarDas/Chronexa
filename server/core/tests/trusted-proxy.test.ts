import { describe, expect, it } from "vitest";
import {
  TrustedProxyConfigError,
  checkDeploymentConfig,
  clientIpFromForwarded,
  ipNetwork,
  isLoopbackUrl,
  parseTrustedProxies,
} from "../trusted-proxy";

const xff = (v: string) => new Headers({ "x-forwarded-for": v });

describe("parseTrustedProxies", () => {
  it("zeroes host bits of a range", () => {
    expect(parseTrustedProxies("10.1.2.3/24")[0].text).toBe("10.1.2.0/24");
  });

  it.each(["0.0.0.0/0", "10.0.0.0/7", "::/0", "2001:db8::/31"])(
    "refuses the overly broad range %j",
    (raw) => {
      expect(() => parseTrustedProxies(raw)).toThrow(/too broad/);
    },
  );

  it("refuses more than 20 entries", () => {
    const raw = Array.from({ length: 21 }, (_, i) => `10.0.0.${i}`).join(",");
    expect(() => parseTrustedProxies(raw)).toThrow(TrustedProxyConfigError);
  });

  it.each([
    "10.0.0.1/24/1",
    "10.0.0.1/x",
    "fe80::1%eth0",
    "1.2.3",
    "01.2.3.4",
    "2001:db8:::1",
  ])("refuses %j", (raw) => {
    expect(() => parseTrustedProxies(raw)).toThrow(TrustedProxyConfigError);
  });
});

describe("CIDR matching", () => {
  const proxies = parseTrustedProxies("172.18.0.0/16, 2001:db8:1::/48");

  it.each([
    ["198.51.100.4, 172.18.255.254", "198.51.100.4"],
    ["198.51.100.4, 172.19.0.1", "172.19.0.1"],
    ["2001:db8:2::9, 2001:db8:1:ffff::1", "2001:db8:2::9"],
    ["2001:db8:2::9, 2001:db8:2::1", "2001:db8:2::1"],
  ])("%j → %j", (chain, ip) => {
    expect(clientIpFromForwarded(xff(chain), proxies)).toBe(ip);
  });

  it("an IPv4 address never matches an IPv6 range and vice versa", () => {
    const v6only = parseTrustedProxies("2001:db8::/32");
    expect(clientIpFromForwarded(xff("172.18.0.1"), v6only)).toBe("172.18.0.1");
  });
});

describe("ipNetwork", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8::/64"],
  ])("%s counts as %s", (ip, network) => {
    expect(ipNetwork(ip)).toBe(network);
  });
});

describe("checkDeploymentConfig", () => {
  const prod = (extra: Record<string, string | undefined>) => ({
    NODE_ENV: "production",
    ...extra,
  });

  it("development without a proxy: forwarded headers are ignored", () => {
    expect(checkDeploymentConfig({ NODE_ENV: "development" }).mode).toBe(
      "direct",
    );
  });

  it("production behind a proxy over https", () => {
    const r = checkDeploymentConfig(
      prod({
        BETTER_AUTH_URL: "https://chronexa.example",
        TRUSTED_PROXY_IPS: "172.18.0.2",
      }),
    );
    expect(r.mode).toBe("proxy");
  });

  it("refuses production on a public URL without TRUSTED_PROXY_IPS", () => {
    expect(() =>
      checkDeploymentConfig(
        prod({ BETTER_AUTH_URL: "https://chronexa.example" }),
      ),
    ).toThrow(/TRUSTED_PROXY_IPS must list/);
  });

  it("refuses production on plain http outside loopback", () => {
    expect(() =>
      checkDeploymentConfig(
        prod({
          BETTER_AUTH_URL: "http://chronexa.example",
          TRUSTED_PROXY_IPS: "172.18.0.2",
        }),
      ),
    ).toThrow(/https/);
  });

  it("refuses production without BETTER_AUTH_URL", () => {
    expect(() => checkDeploymentConfig(prod({}))).toThrow(/BETTER_AUTH_URL/);
  });

  it("refuses an invalid TRUSTED_PROXY_IPS in every environment", () => {
    expect(() =>
      checkDeploymentConfig({
        NODE_ENV: "development",
        TRUSTED_PROXY_IPS: "nope",
      }),
    ).toThrow(TrustedProxyConfigError);
  });

  it("allows a local production build on a loopback URL (pnpm test:http, local checks)", () => {
    expect(
      checkDeploymentConfig(prod({ BETTER_AUTH_URL: "http://127.0.0.1:3100" }))
        .mode,
    ).toBe("direct");
  });

  it.each([
    ["http://localhost:3000", true],
    ["http://127.0.0.1:3100", true],
    ["http://[::1]:3000", true],
    ["http://127.0.0.1.example.com", false],
    ["https://chronexa.example", false],
    ["garbage", false],
  ])("isLoopbackUrl(%j) = %j", (url, expected) => {
    expect(isLoopbackUrl(url)).toBe(expected);
  });
});

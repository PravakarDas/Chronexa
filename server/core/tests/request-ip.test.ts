import { describe, expect, it } from "vitest";
import { clientIpFrom, trustedProxies } from "../request-ip";
import { parseTrustedProxies } from "../trusted-proxy";

const h = (xff?: string, extra: Record<string, string> = {}) =>
  new Headers({
    ...(xff === undefined ? {} : { "x-forwarded-for": xff }),
    ...extra,
  });

const ONE_PROXY = parseTrustedProxies("10.0.0.2");
const TWO_PROXIES = parseTrustedProxies("10.0.0.2, 10.0.1.0/24");

describe("trustedProxies (TRUSTED_PROXY_IPS)", () => {
  it.each([undefined, "", "   "])("%j means no trusted proxy", (raw) => {
    expect(trustedProxies(raw)).toEqual([]);
  });

  it("parses addresses and ranges", () => {
    expect(
      trustedProxies("10.0.0.2, 172.18.0.0/16, 2001:db8::/48").map(
        (p) => p.text,
      ),
    ).toEqual(["10.0.0.2/32", "172.18.0.0/16", "2001:db8::/48"]);
  });

  it.each([
    "1",
    "true",
    "10.0.0.256",
    "10.0.0.2;drop",
    "10.0.0.0/33",
    "10.0.0.2,",
    "not-an-ip",
  ])("rejects the invalid value %j instead of ignoring it", (raw) => {
    expect(() => trustedProxies(raw)).toThrow();
  });
});

describe("clientIpFrom", () => {
  it("ignores X-Forwarded-For and X-Real-IP when no trusted proxy is configured", () => {
    expect(
      clientIpFrom(h("203.0.113.9", { "x-real-ip": "203.0.113.10" }), []),
    ).toBeNull();
  });

  it("never reads the internal client-IP header from a request", () => {
    expect(
      clientIpFrom(
        h(undefined, { "x-chronexa-client-ip": "203.0.113.10" }),
        ONE_PROXY,
      ),
    ).toBeNull();
  });

  it("a proxy that replaces the header: the single entry is the client", () => {
    expect(clientIpFrom(h("203.0.113.7"), ONE_PROXY)).toBe("203.0.113.7");
  });

  it("a client-supplied entry cannot override the address added by the trusted proxy", () => {
    // Client sent "198.51.100.66"; the trusted proxy appended the real peer.
    expect(clientIpFrom(h("198.51.100.66, 203.0.113.7"), ONE_PROXY)).toBe(
      "203.0.113.7",
    );
  });

  it("with two trusted proxies, takes the entry the outer proxy added", () => {
    expect(
      clientIpFrom(h("198.51.100.66, 203.0.113.7, 10.0.1.9"), TWO_PROXIES),
    ).toBe("203.0.113.7");
  });

  it("returns null when every entry is a trusted proxy", () => {
    expect(clientIpFrom(h("10.0.1.9, 10.0.0.2"), TWO_PROXIES)).toBeNull();
  });

  it("returns null when the header is missing", () => {
    expect(clientIpFrom(h(), ONE_PROXY)).toBeNull();
  });

  it.each([
    "not-an-ip",
    "<script>",
    "203.0.113.999",
    "a".repeat(300),
    "203.0.113.7,,10.0.0.2",
    "",
  ])("rejects a malformed chain %j", (bad) => {
    expect(clientIpFrom(h(bad), ONE_PROXY)).toBeNull();
  });

  it("a malformed entry between the client and the proxy fails closed", () => {
    expect(
      clientIpFrom(h("203.0.113.7, garbage, 10.0.0.2"), ONE_PROXY),
    ).toBeNull();
  });

  it("rejects an overly long chain", () => {
    const chain = Array.from({ length: 21 }, (_, i) => `198.51.100.${i}`).join(
      ", ",
    );
    expect(clientIpFrom(h(chain), ONE_PROXY)).toBeNull();
  });

  it.each([
    ["203.0.113.7:51234", "203.0.113.7"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["2001:db8::1", "2001:db8::1"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
  ])("normalises %j", (raw, ip) => {
    expect(clientIpFrom(h(raw), ONE_PROXY)).toBe(ip);
  });

  it("matches a trusted IPv4 proxy written in IPv4-mapped form", () => {
    expect(clientIpFrom(h("203.0.113.7, ::ffff:10.0.0.2"), ONE_PROXY)).toBe(
      "203.0.113.7",
    );
  });
});

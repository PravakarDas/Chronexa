import { describe, expect, it } from "vitest";
import { clientIpFrom, trustedProxyHops } from "../request-ip";

const h = (xff?: string, extra: Record<string, string> = {}) =>
  new Headers({
    ...(xff === undefined ? {} : { "x-forwarded-for": xff }),
    ...extra,
  });

describe("trustedProxyHops", () => {
  it.each([
    [undefined, 0],
    ["", 0],
    ["0", 0],
    ["1", 1],
    [" 2 ", 2],
    ["99", 10],
    ["-1", 0],
    ["1.5", 0],
    ["true", 0],
    ["1; drop", 0],
  ])("%j → %i", (raw, hops) => {
    expect(trustedProxyHops(raw)).toBe(hops);
  });
});

describe("clientIpFrom", () => {
  it("ignores X-Forwarded-For and X-Real-IP when no trusted proxy is configured", () => {
    expect(
      clientIpFrom(h("203.0.113.9", { "x-real-ip": "203.0.113.10" }), 0),
    ).toBeNull();
  });

  it("a client-supplied entry cannot override the address added by the trusted proxy", () => {
    // Client sent "198.51.100.66"; the single trusted proxy appended the real peer.
    expect(clientIpFrom(h("198.51.100.66, 203.0.113.7"), 1)).toBe(
      "203.0.113.7",
    );
  });

  it("with two trusted proxies, takes the entry the outer proxy added", () => {
    expect(clientIpFrom(h("198.51.100.66, 203.0.113.7, 10.0.0.2"), 2)).toBe(
      "203.0.113.7",
    );
  });

  it("returns null when the chain is shorter than the configured hops", () => {
    expect(clientIpFrom(h("203.0.113.7"), 2)).toBeNull();
  });

  it("returns null when the header is missing", () => {
    expect(clientIpFrom(h(), 1)).toBeNull();
  });

  it.each(["not-an-ip", "<script>", "203.0.113.999", "a".repeat(300)])(
    "rejects a malformed address %j",
    (bad) => {
      expect(clientIpFrom(h(bad), 1)).toBeNull();
    },
  );

  it.each([
    ["203.0.113.7:51234", "203.0.113.7"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["2001:db8::1", "2001:db8::1"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
  ])("normalises %j", (raw, ip) => {
    expect(clientIpFrom(h(raw), 1)).toBe(ip);
  });
});

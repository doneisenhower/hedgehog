import { describe, expect, it } from "vitest";
import { hostMatchesRule, isLocalHost, parseIPv4, parseIPv6, parseRule } from "../src/core/hostmatch";

const m = (rule: string, host: string) => {
  const r = parseRule(rule);
  if (!r) throw new Error(`invalid rule ${rule}`);
  return hostMatchesRule(host, r);
};

describe("parse", () => {
  it("ipv4", () => {
    expect(parseIPv4("1.2.3.4")).toBe(0x01020304);
    expect(parseIPv4("256.1.1.1")).toBeNull();
    expect(parseIPv4("1.2.3")).toBeNull();
    expect(parseIPv4("01.2.3.4x")).toBeNull();
  });
  it("ipv6", () => {
    expect(parseIPv6("::1")).toBe(1n);
    expect(parseIPv6("::")).toBe(0n);
    expect(parseIPv6("fe80::1%eth0")).toBe((0xfe80n << 112n) | 1n);
    expect(parseIPv6("::ffff:10.0.0.1")).toBe((0xffffn << 32n) | 0x0a000001n);
    expect(parseIPv6("1:2:3:4:5:6:7:8")).not.toBeNull();
    expect(parseIPv6("1::2::3")).toBeNull();
    expect(parseIPv6("example.com")).toBeNull();
  });
  it("rejects junk rules", () => {
    for (const r of ["", "   ", "# comment", "-bad.com", "a..b", "10.0.0.0/33", "1.2.3.4/abc", "*.", "ex ample.com"]) {
      expect(parseRule(r), r).toBeNull();
    }
  });
});

describe("rule matching", () => {
  it("domain includes subdomains", () => {
    expect(m("example.com", "example.com")).toBe(true);
    expect(m("example.com", "a.b.example.com")).toBe(true);
    expect(m("example.com", "notexample.com")).toBe(false);
    expect(m("example.com", "example.com.evil.net")).toBe(false);
  });
  it("exact and wildcard", () => {
    expect(m("=example.com", "example.com")).toBe(true);
    expect(m("=example.com", "www.example.com")).toBe(false);
    expect(m("*.example.com", "example.com")).toBe(false);
    expect(m("*.example.com", "www.example.com")).toBe(true);
  });
  it("tolerates pasted urls and case", () => {
    expect(m("https://Example.COM/path?q", "www.example.com")).toBe(true);
    expect(m("example.com:8443", "example.com")).toBe(true);
    expect(m("EXAMPLE.com.", "example.com")).toBe(true);
  });
  it("cidr", () => {
    expect(m("10.0.0.0/8", "10.200.1.1")).toBe(true);
    expect(m("10.0.0.0/8", "11.0.0.1")).toBe(false);
    expect(m("0.0.0.0/0", "8.8.8.8")).toBe(true);
    expect(m("fd00::/8", "[fd12::1]")).toBe(true);
    expect(m("::1", "::1")).toBe(true);
    expect(m("[::1]:8080", "::1")).toBe(true);
    // An IP rule never matches a hostname that merely looks similar
    expect(m("10.0.0.1", "10.0.0.1.nip.io")).toBe(false);
  });
});

describe("isLocalHost", () => {
  it.each(["localhost", "app.localhost", "127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "172.31.255.255",
    "169.254.1.1", "100.64.0.1", "::1", "[::1]", "fe80::1", "fd00::5", "printer.local", "nas.home.arpa", "::ffff:192.168.0.1"])(
    "%s is local", (h) => expect(isLocalHost(h)).toBe(true));
  it.each(["example.com", "8.8.8.8", "172.32.0.1", "2001:4860::8888", "localhost.example.com", "router", "::ffff:8.8.8.8",
    "local", "10.0.0.1.nip.io"])(
    "%s is not local", (h) => expect(isLocalHost(h)).toBe(false));
});

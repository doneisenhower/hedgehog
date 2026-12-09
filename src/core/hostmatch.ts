/**
 * Host classification and split-tunnel rule matching. Pure, no browser APIs.
 *
 * Rule syntax (one per entry, case-insensitive):
 *   example.com        -> example.com and every subdomain
 *   =example.com       -> exactly example.com
 *   *.example.com      -> subdomains only, not example.com itself
 *   10.1.2.3           -> that IPv4 address
 *   10.0.0.0/8         -> IPv4 CIDR
 *   fd00::/8, ::1      -> IPv6 address / CIDR
 */

export type ParsedRule =
  | { type: "domain"; domain: string; includeSubdomains: boolean; includeSelf: boolean }
  | { type: "v4"; net: number; prefix: number }
  | { type: "v6"; net: bigint; prefix: number };

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

export function parseIPv4(s: string): number | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

export function parseIPv6(input: string): bigint | null {
  let s = input;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!/^[0-9a-f:.]+$/i.test(s) || !s.includes(":")) return null;
  // Embedded IPv4 tail (::ffff:1.2.3.4)
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIPv4(maybeV4);
    if (v4 === null) return null;
    tail = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    s = s.slice(0, lastColon + 1) + "0:0"; // placeholder groups, replaced below
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const gs = part.split(":");
    const out: number[] = [];
    for (const g of gs) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] ?? "");
  const rest = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  if (!head || !rest) return null;
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  if (tail.length) groups.splice(6, 2, ...tail);
  let n = 0n;
  for (const g of groups) n = (n << 16n) | BigInt(g);
  return n;
}

function v4InCidr(ip: number, net: number, prefix: number): boolean {
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ip & mask) >>> 0) === ((net & mask) >>> 0);
}

function v6InCidr(ip: bigint, net: bigint, prefix: number): boolean {
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return ip >> shift === net >> shift;
}

/** Returns null for invalid rules so the UI can flag them. */
export function parseRule(raw: string): ParsedRule | null {
  let r = raw.trim().toLowerCase();
  if (!r || r.startsWith("#")) return null;
  // Tolerate pasted URLs: strip scheme and path. Without a scheme, "IP/x" is a
  // CIDR attempt and is validated strictly instead of being reinterpreted.
  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(r);
  r = r.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const slash = r.indexOf("/");
  const beforeSlash = slash >= 0 ? r.slice(0, slash) : r;
  const looksIp = parseIPv4(beforeSlash) !== null || parseIPv6(normalizeHost(beforeSlash)) !== null;
  if (slash >= 0 && (hadScheme || !looksIp)) r = beforeSlash;
  else if (slash >= 0) {
    const addr = beforeSlash;
    const prefixStr = r.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefixStr)) return null;
    const prefix = Number(prefixStr);
    const v4 = parseIPv4(addr);
    if (v4 !== null) return prefix <= 32 ? { type: "v4", net: v4, prefix } : null;
    const v6 = parseIPv6(normalizeHost(addr));
    if (v6 !== null) return prefix <= 128 ? { type: "v6", net: v6, prefix } : null;
    return null;
  }
  // Strip a port only where it is unambiguous: "[v6]:port" or "name:port".
  const host = normalizeHost(
    r.startsWith("[") ? r.replace(/\]:\d+$/, "]") : (r.match(/:/g) ?? []).length === 1 ? r.replace(/:\d+$/, "") : r,
  );
  const v4 = parseIPv4(host);
  if (v4 !== null) return { type: "v4", net: v4, prefix: 32 };
  const v6 = parseIPv6(host);
  if (v6 !== null) return { type: "v6", net: v6, prefix: 128 };

  let domain = host;
  let includeSelf = true;
  let includeSubdomains = true;
  if (domain.startsWith("=")) {
    domain = domain.slice(1);
    includeSubdomains = false;
  } else if (domain.startsWith("*.")) {
    domain = domain.slice(2);
    includeSelf = false;
  } else if (domain.startsWith(".")) {
    domain = domain.slice(1);
  }
  const labels = domain.split(".");
  if (!labels.every((l) => LABEL.test(l))) return null;
  return { type: "domain", domain, includeSelf, includeSubdomains };
}

export function compileRules(rules: readonly string[]): ParsedRule[] {
  const out: ParsedRule[] = [];
  for (const r of rules) {
    const p = parseRule(r);
    if (p) out.push(p);
  }
  return out;
}

export function hostMatchesRule(hostRaw: string, rule: ParsedRule): boolean {
  const host = normalizeHost(hostRaw);
  switch (rule.type) {
    case "domain": {
      if (host === rule.domain) return rule.includeSelf;
      return rule.includeSubdomains && host.endsWith("." + rule.domain);
    }
    case "v4": {
      const ip = parseIPv4(host);
      return ip !== null && v4InCidr(ip, rule.net, rule.prefix);
    }
    case "v6": {
      const ip = parseIPv6(host);
      return ip !== null && v6InCidr(ip, rule.net, rule.prefix);
    }
  }
}

export function hostMatchesAny(host: string, rules: readonly ParsedRule[]): boolean {
  return rules.some((r) => hostMatchesRule(host, r));
}

const LOCAL_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
];
const LOCAL_V4_PARSED = LOCAL_V4.map(([a, p]) => ({ net: parseIPv4(a)!, prefix: p }));
const LOCAL_V6 = [
  { net: parseIPv6("::1")!, prefix: 128 },
  { net: parseIPv6("::")!, prefix: 128 },
  { net: parseIPv6("fc00::")!, prefix: 7 }, // ULA
  { net: parseIPv6("fe80::")!, prefix: 10 }, // link-local
];

/** localhost, loopback, RFC1918/ULA, link-local, CGNAT, and mDNS/.localhost names. */
export function isLocalHost(hostRaw: string): boolean {
  const host = normalizeHost(hostRaw);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".home.arpa")) return true;
  const v4 = parseIPv4(host);
  if (v4 !== null) return LOCAL_V4_PARSED.some((r) => v4InCidr(v4, r.net, r.prefix));
  const v6 = parseIPv6(host);
  if (v6 !== null) {
    // IPv4-mapped (::ffff:a.b.c.d)
    if (v6 >> 32n === 0xffffn) {
      const mapped = Number(v6 & 0xffffffffn);
      return LOCAL_V4_PARSED.some((r) => v4InCidr(mapped, r.net, r.prefix));
    }
    return LOCAL_V6.some((r) => v6InCidr(v6, r.net, r.prefix));
  }
  // Single-label names (intranet hosts like "router") are NOT treated as local:
  // with a proxy, Firefox would not resolve them locally anyway, and guessing
  // here could send a public name direct.
  return false;
}

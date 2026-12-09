import { describe, expect, it, vi } from "vitest";
import { Controller, type Deps } from "../src/background/controller";
import type { Region } from "../src/core/types";
import { ApiError, proxyAuthHeader, proxyCredentials, type ProbeResult } from "../src/pia/api";
import { defaults, type Persisted } from "../src/storage/schema";

const R = (id: string): Region => ({ id, name: id.toUpperCase(), iso: "XX", host: `${id}.http-proxy.privateinternetbrowsing.com`, port: 443 });
const REGIONS = [R("austria"), R("belgium"), R("france"), R("ireland"), R("norway")];
const TOKEN = "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb";
const NOW = 1_000_000_000_000;

interface Harness {
  c: Controller;
  deps: Deps;
  /** host of the candidate/active proxy at the moment each probe ran */
  probedHosts: string[];
  notes: string[];
  saved: Partial<Persisted>[];
  clock: { t: number };
}

function setup(opts: {
  persisted?: Partial<Persisted>;
  probe?: (host: string | undefined, n: number) => ProbeResult;
  tokenValid?: (t: string) => boolean;
  login?: (u: string, p: string) => string;
} = {}): Harness {
  const clock = { t: NOW };
  const probedHosts: string[] = [];
  const notes: string[] = [];
  const saved: Partial<Persisted>[] = [];
  const p: Persisted = {
    ...defaults(),
    intent: { on: true, region: "austria" },
    auth: { username: "p1234567", password: "pw", token: TOKEN, obtainedAt: NOW },
    regionCache: { fetchedAt: NOW, regions: REGIONS },
    latency: { austria: 20, belgium: 30, france: 40, ireland: 50, norway: 60 },
    ...opts.persisted,
  };
  let c!: Controller;
  const deps: Deps = {
    login: vi.fn(async (u: string, pw: string) => (opts.login ? opts.login(u, pw) : "cccccccccccccccc" + "dddddddddddddddd")),
    tokenValid: vi.fn(async (t: string) => (opts.tokenValid ? opts.tokenValid(t) : true)),
    fetchRegions: vi.fn(async () => REGIONS),
    probe: vi.fn(async () => {
      const s = c.snapshot();
      const host = (s.candidate ?? s.proxy)?.host;
      probedHosts.push(host ?? "NONE");
      return opts.probe ? opts.probe(host, probedHosts.length) : { ok: true as const, ip: "1.2.3.4" };
    }),
    measureAll: vi.fn(async () => p.latency),
    applyPrivacy: vi.fn(async () => []),
    save: vi.fn(async (x) => void saved.push(x)),
    notify: (t, m) => void notes.push(`${t}: ${m}`),
    isIncognitoAllowed: async () => true,
    onChange: () => undefined,
    now: () => clock.t,
    sleep: async () => undefined,
    extensionOrigin: "moz-extension://x/",
  };
  c = new Controller(p, deps);
  return { c, deps, probedHosts, notes, saved, clock };
}

const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

describe("Controller connect ladder", () => {
  it("startup with intent on: connecting synchronously, then connected via chosen region", async () => {
    const h = setup();
    const p = h.c.init();
    expect(h.c.getStatus()).toBe("connecting"); // before any await
    await p;
    await settle();
    expect(h.c.getStatus()).toBe("connected");
    const snap = h.c.snapshot();
    expect(snap.proxy?.host).toBe(REGIONS[0]!.host);
    expect(snap.proxy?.authHeader).toBe(proxyAuthHeader(TOKEN));
    expect(snap.candidate).toBeNull();
    expect(h.c.uiState().exitIp).toBe("1.2.3.4");
  });

  it("not logged in => blocked, never connected", async () => {
    const h = setup({ persisted: { auth: null } });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("blocked");
    expect(h.c.snapshot().proxy).toBeNull();
    expect(h.c.uiState().lastError).toMatch(/Log in/);
    expect(h.deps.probe).not.toHaveBeenCalled();
  });

  it("fails over to the next-best region when the chosen one is dead", async () => {
    const h = setup({ probe: (host) => (host?.startsWith("austria") ? { ok: false, kind: "network", detail: "x" } : { ok: true, ip: "5.5.5.5" }) });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("connected");
    expect(h.c.snapshot().proxy?.host).toMatch(/^belgium/);
    expect(h.probedHosts.filter((x) => x.startsWith("austria"))).toHaveLength(2);
    expect(h.c.uiState().lastError).toMatch(/AUSTRIA unavailable; using BELGIUM/);
  });

  it("with region failover disabled, a dead region => blocked", async () => {
    const h = setup({
      persisted: { settings: { ...defaults().settings, allowRegionFailover: false } },
      probe: () => ({ ok: false, kind: "network", detail: "x" }),
    });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("blocked");
    expect(new Set(h.probedHosts)).toEqual(new Set([REGIONS[0]!.host]));
    expect(h.notes.join()).toMatch(/blocked/);
  });

  it("rejected token is renewed with the stored password, then connects", async () => {
    let tokenOk = false;
    const h = setup({
      tokenValid: (t) => t !== TOKEN,
      probe: () => (tokenOk ? { ok: true, ip: "9.9.9.9" } : { ok: false, kind: "network", detail: "407" }),
      login: () => {
        tokenOk = true;
        return "eeeeeeeeeeeeeeeeffffffffffffffff";
      },
    });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("connected");
    expect(h.deps.login).toHaveBeenCalledWith("p1234567", "pw");
    expect(h.c.snapshot().proxy?.authHeader).toBe(proxyAuthHeader("eeeeeeeeeeeeeeeeffffffffffffffff"));
  });

  it("rejected token without a stored password => blocked asking to log in", async () => {
    const h = setup({
      persisted: { auth: { username: "u", password: null, token: TOKEN, obtainedAt: NOW } },
      tokenValid: () => false,
      probe: () => ({ ok: false, kind: "network", detail: "407" }),
    });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("blocked");
    expect(h.c.uiState().lastError).toMatch(/expired/);
    expect(h.deps.login).not.toHaveBeenCalled();
  });

  it("saved password rejected by PIA => blocked asking to log in", async () => {
    const h = setup({
      tokenValid: () => false,
      probe: () => ({ ok: false, kind: "network", detail: "407" }),
      login: () => {
        throw new ApiError("no", "auth", 401);
      },
    });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("blocked");
    expect(h.c.uiState().lastError).toMatch(/rejected the saved credentials/);
  });

  it("probe that reports traffic outside PIA => blocked immediately with a leak notification", async () => {
    const h = setup({ probe: () => ({ ok: false, kind: "leak", ip: "71.0.0.1" }) });
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("blocked");
    expect(h.c.snapshot().proxy).toBeNull();
    expect(h.notes.join()).toMatch(/leak/i);
    expect(h.probedHosts).toHaveLength(1); // no further attempts after a leak
  });

  it("turning off mid-connect aborts the ladder and goes direct", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = setup();
    (h.deps.probe as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      await gate;
      return { ok: true, ip: "1.1.1.1" };
    });
    await h.c.init();
    await h.c.setIntent(false);
    release();
    await settle();
    expect(h.c.getStatus()).toBe("off");
    expect(h.c.snapshot().proxy).toBeNull();
    expect(h.c.snapshot().intentOn).toBe(false);
  });

  it("changing region while connected stops using the old proxy immediately", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    expect(h.c.getStatus()).toBe("connected");
    const p = h.c.setIntent(true, "france");
    expect(h.c.getStatus()).toBe("connecting");
    expect(h.c.snapshot().proxy).toBeNull();
    await p;
    await settle();
    expect(h.c.snapshot().proxy?.host).toMatch(/^france/);
  });

  it("whenSettled resolves when connecting finishes", async () => {
    const h = setup();
    const init = h.c.init();
    const waited = h.c.whenSettled(10_000);
    await init;
    await waited;
    await settle();
    expect(h.c.getStatus()).toBe("connected");
  });
});

describe("Controller health and recovery", () => {
  it("two failed health checks trigger a reconnect with a fresh isolation key", async () => {
    let fail = false;
    const h = setup({ probe: () => (fail ? { ok: false, kind: "network", detail: "timeout" } : { ok: true, ip: "1.2.3.4" }) });
    await h.c.init();
    await settle();
    const key1 = h.c.snapshot().proxy!.isolationKey;
    fail = true;
    await h.c.tick();
    expect(h.c.getStatus()).toBe("degraded");
    expect(h.c.snapshot().proxy).not.toBeNull(); // still routed while degraded
    fail = false;
    await h.c.tick(); // recovers without reconnect
    expect(h.c.getStatus()).toBe("connected");
    fail = true;
    await h.c.tick();
    await h.c.tick();
    fail = false;
    await settle();
    expect(h.c.getStatus()).toBe("connected");
    expect(h.c.snapshot().proxy!.isolationKey).not.toBe(key1);
  });

  it("wake rotates the isolation key", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    const k = h.c.snapshot().proxy!.isolationKey;
    h.c.onWake();
    expect(h.c.snapshot().proxy!.isolationKey).not.toBe(k);
  });

  it("proactively renews an old token while connected", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    h.clock.t += 13 * 60 * 60 * 1000;
    await h.c.tick();
    expect(h.deps.login).toHaveBeenCalledTimes(1);
    expect(h.c.snapshot().proxy!.authHeader).toBe(proxyAuthHeader("cccccccccccccccc" + "dddddddddddddddd"));
    expect(h.c.getStatus()).toBe("connected");
  });

  it("leak tripwire from the network layer blocks everything", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    h.c.onLeakDetected("example.com via DIRECT");
    expect(h.c.getStatus()).toBe("blocked");
    expect(h.c.snapshot().proxy).toBeNull();
  });

  it("logout while on => blocked, not direct", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    await h.c.logout();
    expect(h.c.getStatus()).toBe("blocked");
    expect(h.c.snapshot().intentOn).toBe(true);
  });

  it("disabling remember-password wipes the stored password", async () => {
    const h = setup();
    await h.c.init();
    await h.c.saveSettings({ ...defaults().settings, rememberPassword: false });
    const last = h.saved.filter((s) => s.auth).at(-1);
    expect(last?.auth?.password).toBeNull();
  });
});

describe("proxy auth challenges (prompt suppression)", () => {
  it("a burst of challenges shares one re-login and gets the new credentials", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => h.c.proxyAuthCredentials()));
    expect(h.deps.login).toHaveBeenCalledTimes(1);
    const fresh = proxyCredentials("cccccccccccccccc" + "dddddddddddddddd");
    for (const r of results) expect(r).toEqual(fresh);
    // The proxy header was swapped too, so new requests stop failing
    expect(h.c.snapshot().proxy!.authHeader).toBe(proxyAuthHeader("cccccccccccccccc" + "dddddddddddddddd"));
    // Within the throttle window, no further logins
    await h.c.proxyAuthCredentials();
    expect(h.deps.login).toHaveBeenCalledTimes(1);
  });

  it("when renewal needs the user: null, kill switch engaged, waiters released by a later login", async () => {
    const h = setup({ persisted: { auth: { username: "u", password: null, token: TOKEN, obtainedAt: NOW } } });
    await h.c.init();
    await settle();
    expect(await h.c.proxyAuthCredentials()).toBeNull();
    expect(h.c.getStatus()).toBe("blocked");
    const waiting = h.c.waitForLogin(60_000);
    await h.c.login("u", "pw2", false);
    expect(await waiting).toEqual(proxyCredentials("cccccccccccccccc" + "dddddddddddddddd"));
  });

  it("waiters get null when the user turns the proxy off", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    const waiting = h.c.waitForLogin(60_000);
    await h.c.setIntent(false);
    expect(await waiting).toBeNull();
  });
});

describe("region proxies, region list changes, activity log", () => {
  it("builds per-container region proxies only while connected, rotating with the main key", async () => {
    const h = setup({ persisted: { settings: { ...defaults().settings, containerRules: { c1: "region:france", c2: "region:nowhere" } } } });
    expect(h.c.snapshot().regionProxies).toEqual({});
    await h.c.init();
    await settle();
    const rp = h.c.snapshot().regionProxies;
    expect(Object.keys(rp)).toEqual(["france"]);
    expect(rp.france!.host).toBe(R("france").host);
    expect(h.c.isOurProxy(R("france").host, 443)).toBe(true);
    const k = rp.france!.isolationKey;
    h.c.onWake();
    expect(h.c.snapshot().regionProxies.france!.isolationKey).not.toBe(k);
    h.c.onLeakDetected("x");
    expect(h.c.snapshot().regionProxies).toEqual({});
  });

  it("notifies when a region you use disappears from PIA's list", async () => {
    const h = setup({ persisted: { regionCache: { fetchedAt: 0, regions: REGIONS }, intent: { on: true, region: "norway" } } });
    (h.deps.fetchRegions as ReturnType<typeof vi.fn>).mockResolvedValue([...REGIONS.filter((r) => r.id !== "norway"), R("spain")]);
    await h.c.init();
    await settle();
    expect(h.notes.join()).toMatch(/no longer offers NORWAY/);
    expect(h.c.getEvents().map((e) => e.msg).join()).toMatch(/removed NORWAY; added SPAIN/);
    expect(h.c.getStatus()).toBe("blocked"); // pinned region gone: blocked, not silently moved
  });

  it("logs connection events", async () => {
    const h = setup();
    await h.c.init();
    await settle();
    const msgs = h.c.getEvents().map((e) => e.msg);
    expect(msgs.some((m) => /Connected via AUSTRIA/.test(m))).toBe(true);
    await h.c.clearEvents();
    expect(h.c.getEvents()).toEqual([]);
  });
});

describe("private-window warning", () => {
  it("is shown when private access is missing, can be dismissed, and clears when access is granted", async () => {
    let allowed = false;
    const h = setup();
    h.deps.isIncognitoAllowed = async () => allowed;
    await h.c.init();
    await settle();
    expect(h.c.uiState()).toMatchObject({ privateWindowsUnprotected: true, showPrivateWindowWarning: true });
    await h.c.saveSettings({ ...h.c.uiState().settings, dismissPrivateWindowWarning: true });
    expect(h.c.uiState()).toMatchObject({ privateWindowsUnprotected: true, showPrivateWindowWarning: false });
    allowed = true;
    await h.c.refreshIncognito();
    expect(h.c.uiState()).toMatchObject({ privateWindowsUnprotected: false, showPrivateWindowWarning: false });
  });
});

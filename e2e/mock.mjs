/**
 * Local stand-ins for PIA, for the e2e suite:
 *   pia-api.test:8443    token / account / status API, plus serverlist.test:8443/proxy
 *   {alpha,beta,gamma}.proxy.test:9443/9444/9445   HTTPS proxies (gamma is never started)
 *   site.test:8080, bypass.test:8080               sentinel web server
 *
 * The sentinel records whether each hit arrived through one of our proxies.
 * In these tests, a hit that did not arrive via a proxy is a LEAK.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const CERT_DIR = join(import.meta.dirname, ".certs");
export const HOSTS = ["pia-api.test", "serverlist.test", "alpha.proxy.test", "beta.proxy.test", "gamma.proxy.test", "site.test", "bypass.test"];
export const USER = "p1234567";
export const PASS = "correct horse";

function cert() {
  if (!existsSync(join(CERT_DIR, "key.pem"))) {
    mkdirSync(CERT_DIR, { recursive: true });
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30",
      "-keyout", join(CERT_DIR, "key.pem"), "-out", join(CERT_DIR, "cert.pem"),
      "-subj", "/CN=pia-e2e", "-addext", `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(",")}`,
    ], { stdio: "ignore" });
  }
  return { key: readFileSync(join(CERT_DIR, "key.pem")), cert: readFileSync(join(CERT_DIR, "cert.pem")) };
}

const listen = (server, port) =>
  new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(port, "127.0.0.1", () => res(server));
  });

export async function startMocks() {
  const tls = cert();
  const state = {
    tokens: new Set(),
    viaProxyPorts: new Set(), // local ports of proxy->target sockets
    hits: [], // sentinel hits: {host, path, viaProxy}
    proxyModes: { alpha: "ok", beta: "ok" }, // ok | reset | auth | hang
    proxyConnects: { alpha: 0, beta: 0 },
    authFailures: 0,
    logins: 0,
    password: PASS,
  };
  const isVia = (sock) => state.viaProxyPorts.has(sock.remotePort);

  // ---------- API + server list ----------
  const api = https.createServer(tls, (req, res) => {
    const url = new URL(req.url, "https://x");
    const json = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && url.pathname === "/api/client/v2/token") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        state.logins++;
        let u;
        try { u = JSON.parse(body); } catch { return json(400, {}); }
        if (u.username !== USER || u.password !== state.password) return json(401, { message: "bad" });
        const token = randomBytes(16).toString("hex");
        state.tokens.add(token);
        json(200, { token });
      });
      return;
    }
    if (url.pathname === "/api/client/v2/account") {
      const t = (req.headers.authorization ?? "").replace(/^Token /, "");
      return state.tokens.has(t) ? json(200, { username: USER }) : json(401, {});
    }
    if (url.pathname === "/api/client/services/https/status") {
      return json(200, { connected: isVia(req.socket), ip: isVia(req.socket) ? "203.0.113.7" : "198.51.100.1" });
    }
    if (url.pathname === "/proxy") {
      return json(200, [
        { name: "Alpha", iso: "CH", dns: "alpha.proxy.test", ping: "127.0.0.1", port: 9443, mace: 80 },
        { name: "Beta", iso: "IS", dns: "beta.proxy.test", ping: "127.0.0.1", port: 9444, mace: 80 },
        { name: "Gamma (never up)", iso: "NZ", dns: "gamma.proxy.test", ping: "127.0.0.1", port: 9445, mace: 80 },
        { name: "Evil", iso: "EV", dns: "evil.example.com", ping: "1.1.1.1", port: 443, mace: 80 },
      ]);
    }
    json(404, {});
  });

  // ---------- HTTPS proxies ----------
  const authOk = (h) => {
    const m = /^Basic (.+)$/.exec(h ?? "");
    if (!m) return false;
    const [u, ...rest] = Buffer.from(m[1], "base64").toString().split(":");
    return state.tokens.has(u + rest.join(":"));
  };
  const resolveTarget = (host) => (host.endsWith(".test") ? "127.0.0.1" : host);
  function makeProxy(name) {
    const s = https.createServer(tls, (req, res) => {
      // Origin-form request: a latency probe hitting the proxy host itself
      if (req.url.startsWith("/")) return void res.writeHead(200).end("proxy ok");
      if (state.proxyModes[name] !== "ok") return void req.socket.destroy();
      if (!authOk(req.headers["proxy-authorization"])) {
        state.authFailures++;
        res.writeHead(407, { "proxy-authenticate": 'Basic realm="pia"' });
        return void res.end();
      }
      const target = new URL(req.url);
      const out = http.request(
        { host: resolveTarget(target.hostname), port: target.port || 80, path: target.pathname + target.search, method: req.method,
          headers: { ...req.headers, host: target.host }, agent: false },
        (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); },
      );
      out.on("socket", (sock) => sock.on("connect", () => state.viaProxyPorts.add(sock.localPort)));
      out.on("error", () => res.destroy());
      req.pipe(out);
    });
    const sockets = new Set();
    s.on("connection", (so) => {
      sockets.add(so);
      so.on("close", () => sockets.delete(so));
    });
    s.destroyAll = () => sockets.forEach((so) => so.destroy());
    s.on("connect", (req, clientSock, head) => {
      state.proxyConnects[name]++;
      const mode = state.proxyModes[name];
      if (mode === "reset") return void clientSock.destroy();
      if (mode === "hang") return;
      if (mode === "auth" || !authOk(req.headers["proxy-authorization"])) {
        state.authFailures++;
        clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="pia"\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const [host, port] = req.url.split(":");
      const out = net.connect(Number(port), resolveTarget(host), () => {
        state.viaProxyPorts.add(out.localPort);
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) out.write(head);
        out.pipe(clientSock);
        clientSock.pipe(out);
      });
      out.on("error", () => clientSock.destroy());
      clientSock.on("error", () => out.destroy());
    });
    return s;
  }

  // ---------- sentinel ----------
  const site = http.createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    state.hits.push({ host, path: req.url, viaProxy: isVia(req.socket), at: Date.now() });
    if (req.url === "/favicon.ico") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(`<!doctype html><title>sentinel</title><h1 id="ok">${host}${req.url}</h1>`);
  });

  const servers = {
    api: await listen(api, 8443),
    alpha: await listen(makeProxy("alpha"), 9443),
    beta: await listen(makeProxy("beta"), 9444),
    site: await listen(site, 8080),
  };

  return {
    state,
    setPassword(p) {
      state.password = p;
    },
    /** Sentinel hits that did NOT come through a proxy. */
    directHits: (host) => state.hits.filter((h) => !h.viaProxy && (!host || h.host === host)),
    proxiedHits: (host) => state.hits.filter((h) => h.viaProxy && (!host || h.host === host)),
    /** Really stop a proxy (connection refused), not just misbehave. */
    async killProxy(name) {
      await new Promise((r) => {
        servers[name].close(() => r());
        servers[name].destroyAll();
      });
    },
    async reviveProxy(name) {
      servers[name] = await listen(makeProxy(name), name === "alpha" ? 9443 : 9444);
    },
    async close() {
      for (const s of Object.values(servers)) {
        const closed = new Promise((r) => s.close(() => r()));
        s.destroyAll?.();
        s.closeAllConnections?.();
        await closed;
      }
    },
  };
}

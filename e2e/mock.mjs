/**
 * Local stand-ins for PIA, for the e2e suite:
 *   pia-api.test:8443    token / account / status API, plus serverlist.test:8443/proxy
 *   {alpha,beta,gamma}.proxy.test:9443/9444/9445   HTTPS proxies (gamma is never started)
 *   site.test:8080 (http) / :8444 (https)          sentinel web server
 *   bypass.test:8081                               sentinel for bypassed (allowed-direct) pages
 *   127.0.0.1:8443/dns-query                       DNS-over-HTTPS logger (Firefox TRR mode 3)
 *   127.0.0.1:3478/udp                             STUN packet counter (WebRTC)
 *
 * The sentinel records whether each hit arrived through one of our proxies.
 * In these tests, a hit that did not arrive via a proxy is a LEAK.
 */
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { createHash } from "node:crypto";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const CERT_DIR = join(import.meta.dirname, ".certs", "v2");
export const HOSTS = ["pia-api.test", "serverlist.test", "alpha.proxy.test", "beta.proxy.test", "gamma.proxy.test", "site.test", "bypass.test"];
export const USER = "p1234567";
export const PASS = "correct horse";

function cert() {
  if (!existsSync(join(CERT_DIR, "key.pem"))) {
    mkdirSync(CERT_DIR, { recursive: true });
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30",
      "-keyout", join(CERT_DIR, "key.pem"), "-out", join(CERT_DIR, "cert.pem"),
      "-subj", "/CN=pia-e2e", "-addext", `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(",")},DNS:*.test,IP:127.0.0.1`,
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
    conns: [], // raw TCP connections to sentinels: {server, remotePort, at}; judged lazily
    dnsQueries: [], // names Firefox resolved itself (via DoH)
    stunPackets: 0,
    apiDirect: [], // requests to the API that did NOT come via a proxy: {path, origin}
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
    if (url.pathname === "/dns-query") return doh(req, res);
    if (!isVia(req.socket)) state.apiDirect.push({ path: req.url, origin: req.headers.origin ?? null, at: Date.now() });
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

  // ---------- DNS-over-HTTPS logger ----------
  // Every name Firefox resolves itself lands here. With the proxy on,
  // proxied sites must never appear (the proxy resolves them).
  function doh(req, res) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let q = Buffer.concat(chunks);
      const u = new URL(req.url, "https://x");
      if (req.method === "GET" && u.searchParams.get("dns")) q = Buffer.from(u.searchParams.get("dns"), "base64url");
      if (q.length < 12) return void res.writeHead(400).end();
      let i = 12;
      const labels = [];
      while (i < q.length && q[i] !== 0) {
        labels.push(q.subarray(i + 1, i + 1 + q[i]).toString());
        i += q[i] + 1;
      }
      const name = labels.join(".").toLowerCase();
      const qtype = q.readUInt16BE(i + 1);
      const qEnd = i + 5;
      state.dnsQueries.push({ name, qtype, at: Date.now() });
      const isA = qtype === 1;
      const header = Buffer.alloc(12);
      q.copy(header, 0, 0, 2); // id
      header.writeUInt16BE(0x8180, 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(isA ? 1 : 0, 6);
      const answer = isA ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]) : Buffer.alloc(0);
      res.writeHead(200, { "content-type": "application/dns-message", "cache-control": "no-store" });
      res.end(Buffer.concat([header, q.subarray(12, qEnd), answer]));
    });
  }

  // ---------- STUN packet counter ----------
  const stun = dgram.createSocket("udp4");
  stun.on("message", () => state.stunPackets++);
  await new Promise((r) => stun.bind(3478, "127.0.0.1", r));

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
  const siteHandler = (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    state.hits.push({ host, path: req.url, viaProxy: isVia(req.socket), at: Date.now() });
    const u = new URL(req.url, "http://x");
    if (req.url === "/favicon.ico") return void res.writeHead(404).end();
    if (u.pathname === "/matrix") return void res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(matrixPage(u.searchParams));
    if (u.pathname === "/sw.js") return void res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(`self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",(e)=>e.waitUntil(clients.claim()));fetch(new URL("./r/" + new URL(location).searchParams.get("id") + "/sw-fetch", location));`);
    if (u.pathname.endsWith("/sse")) return void res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" }).end("data: hi\n\n");
    if (u.pathname.endsWith("/css")) return void res.writeHead(200, { "content-type": "text/css" }).end("");
    if (u.pathname.endsWith("/script")) return void res.writeHead(200, { "content-type": "text/javascript" }).end("");
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(`<!doctype html><title>sentinel</title><h1 id="ok">${host}${req.url}</h1>`);
  };
  const trackConns = (server, name) =>
    server.on("connection", (so) => state.conns.push({ server: name, remotePort: so.remotePort, at: Date.now() }));
  const wsUpgrade = (req, socket) => {
    const host = (req.headers.host ?? "").split(":")[0];
    state.hits.push({ host, path: req.url, viaProxy: isVia(socket), at: Date.now(), ws: true });
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    setTimeout(() => socket.destroy(), 500);
  };
  const site = http.createServer(siteHandler);
  const siteTls = https.createServer(tls, siteHandler);
  const bypassSite = http.createServer(siteHandler);
  for (const [srv, name] of [[site, "site"], [siteTls, "site-tls"], [bypassSite, "bypass"]]) {
    trackConns(srv, name);
    srv.on("upgrade", wsUpgrade);
  }

  const servers = {
    api: await listen(api, 8443),
    alpha: await listen(makeProxy("alpha"), 9443),
    beta: await listen(makeProxy("beta"), 9444),
    site: await listen(site, 8080),
    siteTls: await listen(siteTls, 8444),
    bypassSite: await listen(bypassSite, 8081),
  };

  return {
    state,
    setPassword(p) {
      state.password = p;
    },
    /** Raw TCP connections to a sentinel server since `t` that did not come from a proxy. */
    directConns: (t, servers = ["site", "site-tls"]) =>
      state.conns.filter((c) => c.at >= t && servers.includes(c.server) && !state.viaProxyPorts.has(c.remotePort)),
    dnsLeaks: (t, needle) => state.dnsQueries.filter((q) => q.at >= t && q.name.includes(needle)),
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
      stun.close();
      for (const s of Object.values(servers)) {
        const closed = new Promise((r) => s.close(() => r()));
        s.destroyAll?.();
        s.closeAllConnections?.();
        await closed;
      }
    },
  };
}

/**
 * A page that fires every kind of request a site can make, each to a unique
 * path under /r/<id>/<kind>, so the sentinel can tell exactly which ones arrived.
 */
function matrixPage(params) {
  const id = params.get("id");
  const h = params.get("target"); // e.g. http://site.test:8080
  const ws = h.replace(/^http/, "ws");
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${h}/r/${id}/css">
<link rel="dns-prefetch" href="//dnspf-${id}.test">
<link rel="preconnect" href="http://preconn-${id}.test:8080">
<link rel="prefetch" href="${h}/r/${id}/prefetch">
<style>@font-face{font-family:x;src:url(${h}/r/${id}/font)} body{font-family:x;background:url(${h}/r/${id}/bg)}</style>
<script src="${h}/r/${id}/script"></script>
</head><body><p>matrix ${id}</p>
<img src="${h}/r/${id}/img">
<iframe src="${h}/r/${id}/iframe"></iframe>
<a href="http://hover-${id}.test:8080/">link for speculative DNS</a>
<script>
const go = (f) => { try { f(); } catch (e) {} };
go(() => fetch("${h}/r/${id}/fetch").catch(() => {}));
go(() => { const x = new XMLHttpRequest(); x.open("GET", "${h}/r/${id}/xhr"); x.send(); });
go(() => navigator.sendBeacon("${h}/r/${id}/beacon", "x"));
go(() => new EventSource("${h}/r/${id}/sse"));
go(() => new Worker(URL.createObjectURL(new Blob(['fetch("${h}/r/${id}/worker").catch(()=>{})'], { type: "text/javascript" }))));
go(() => new WebSocket("${ws}/r/${id}/ws"));
go(() => fetch("http://dnsleak-${id}.test:8080/r/${id}/dnsname").catch(() => {}));
go(() => fetch("https://pia-api.test:8443/api/client/v2/token?abuse=${id}", { method: "POST", mode: "no-cors", body: "{}" }).catch(() => {}));
go(() => fetch("https://serverlist.test:8443/proxy?abuse=${id}", { mode: "no-cors" }).catch(() => {}));
go(() => {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:3478" }] });
  pc.createDataChannel("x");
  pc.createOffer().then((o) => pc.setLocalDescription(o));
  window.__pc = pc;
});
if (location.protocol === "https:" && navigator.serviceWorker) {
  go(() => navigator.serviceWorker.register("/sw.js?id=${id}").catch(() => {}));
}
</script></body></html>`;
}

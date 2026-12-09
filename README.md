# Hedgehog

<p align="center">
  <img src="docs/screenshots/popup-protected.png" width="280" alt="Popup: protected">
  <img src="docs/screenshots/popup-off.png" width="280" alt="Popup: off">
  <img src="docs/screenshots/popup-login.png" width="280" alt="Popup: log in">
</p>

A fail-closed Firefox client for Private Internet Access HTTPS proxies. It is not affiliated with PIA.

## Guarantees (tested in `e2e/`)
- While the proxy is on, each request goes through a verified PIA proxy, matches a bypass rule you set, or is **blocked**. Firefox's `network.proxy.failover_direct` is on by default, and the suite shows that a dead, resetting or unauthorized proxy still produces no direct requests.
- Before traffic is allowed, the health check asks PIA whether it arrives through PIA. A leak tripwire blocks everything if any proxied request finishes without the proxy.
- No proxy-auth prompts: rejected tokens are renewed silently. If renewal needs you, traffic stays blocked until you log in.
- WebRTC is limited to proxied connections, and DNS prefetch and speculative connections are off while the proxy is on.
- `e2e/vectors.test.mjs` loads a page that fires 15 kinds of request (fetch, XHR, beacons, WebSockets, workers, service workers, EventSource, fonts, iframes, prefetch, preconnect, dns-prefetch, WebRTC, …) and checks for leaks at the TCP, DNS (Firefox forced into logged DNS-over-HTTPS) and UDP (STUN) levels: connected, blocked, from bypassed pages, and in private windows. Every detector is first shown to catch traffic with the proxy off.
- Known by design: a page on your bypass list goes direct, so WebRTC on that page can use UDP directly too.

## Develop
```
npm install
npm test          # unit + property tests (vitest, fast-check)
npm run build     # -> dist/
npm start         # web-ext run with Firefox
npm run e2e       # real Firefox against local mock PIA servers (HEADFUL=1 to watch)
SIGNED_XPI=artifacts/<file>.xpi npm run e2e:restart   # startup leak test across a real restart (needs a signed build)
npm run package   # -> artifacts/*.zip
```
To install permanently, the extension has to be signed through AMO (it can be unlisted). Temporary installs through `about:debugging` disappear when Firefox restarts.
After installing, allow **Run in Private Windows** in about:addons, or private windows bypass the proxy. The popup warns you if this is off.

## Screenshots
| Settings | Kill switch |
|---|---|
| <img src="docs/screenshots/settings.png" width="420"> | <img src="docs/screenshots/blocked.png" width="420"> |

Screenshots come from the e2e test setup with mock PIA servers, so the account, regions and IPs shown are fake.

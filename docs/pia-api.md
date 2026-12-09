# PIA proxy API notes (from Phase 0 research, Dec 2026)

Confirmed by reading the official extension (v4.0.5, AMO) and by direct requests.

| What | Value |
|---|---|
| Login | `POST https://www.privateinternetaccess.com/api/client/v2/token`, JSON `{username, password}`, returns `{token}`. 401 means wrong credentials; 429 means rate limited. |
| Token check | `GET .../api/client/v2/account` with `Authorization: Token <token>` |
| Server list | `GET https://serverlist.piaservers.net/proxy`: unsigned JSON array of `{name, iso, dns, ping, port, mace}`. 44 regions, all on port 443. |
| Proxy hosts | `<region>.http-proxy.privateinternetbrowsing.com:443`, an **HTTPS** (TLS) proxy |
| Proxy auth | Basic: username = first half of the token, password = second half |
| Egress check | `GET .../api/client/services/https/status` returns `{connected: bool, ip}` |

The server list is not signed, so every entry is validated strictly: the host must match the regex above and the port must be 443. Anything else is dropped.
The official extension also ships a hard-coded non-PIA fallback node (`*.gen4.ninja:9001`) and analytics; this rewrite does neither.

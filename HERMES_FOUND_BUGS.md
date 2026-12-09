# HERMES_FOUND_BUGS.md

**Project:** WaSphere — wa-server package (fork: `Azan-Shah/wasphere`)
**Found by:** Hermes agent, during the 2026-12-01 ePTW production incident
**Updated:** 2026-12-09 — Bugs 2–4 resolved in source. Production verification for the ePTW session is pending.
**Migration follow-up:** the [Baileys 7.2.0 overlay](DEPLOYMENT_BAILEYS_7.2.0.md) supersedes the historical rc14 advice and retains the socket readiness and structured-error fixes.
**Status of prod when found:** `eptw` WhatsApp session dead — cannot re-pair, no QR ever served, zero messages sendable

---

## Original pairing incident (Bug 1, resolved in v1.3.0)

WhatsApp now **rejects wa-server's client fingerprint at registration**: every fresh pairing attempt reaches
`not logged in, attempting registration...` and is disconnected within ~1 second with
`Disconnected — code: 405, Method Not Allowed`. No QR is ever generated, so the dead session can never be
re-linked. **All WhatsApp blasts on prod are blocked.**

Root cause: wa-server pins **`@whiskeysockets/baileys` 6.7.21** (pre-2026-05) and declares the legacy
**WEB platform** in the Baileys handshake. WhatsApp tightened pairing acceptance around 30 Nov 2026 and refuses
new registrations from that fingerprint. Public Baileys issues match every symptom (refs at the bottom).

**Fix in one line:** bump Baileys **6.7.21 → 6.7.24** (drop-in, same major) **and** replace the hand-rolled WEB
browser array with a **`Browsers.*` preset** (macOS per Baileys PR #2365; ubuntu is the README-documented QR
config). If 405 persists after that, move to **7.0.0-rc14** (breaking changes —
https://whiskey.so/migrate-latest).

---

## Incident timeline (evidence, all UTC)

| When | Event |
|---|---|
| 30 Nov 21:33 | `eptw` session drops mid-flight: stream error **503**. Every automatic reconnect from then on fails with **405**. Session marked `failed` (`retryCount: 2`). |
| 01 Dec (pre-logout) | Send attempt against the dead session: **3 consecutive HTTP 500s**, 0 delivered; blast script aborted by design. |
| 01 Dec 01:38 | wa-server container restarted → same **405** on reconnect (`retryCount: 1`). |
| 01 Dec 01:41:30 | Clean logout via API (stale creds cleared OK) + fresh re-init → `connected to WA → not logged in, attempting registration...` → **405 within ~1 s**. Session `failed`. **QR never served.** |

Phone-side was cleaned during diagnosis (stale linked-device entry removed, linked-device slots fine) — no QR
prompt ever reaches the phone. The number is **not** banned. Failure reproduces from a completely clean auth
state, so it is server-side rejection of the client, not corrupted creds.

The live handshake log shows what our client declares:

```json
{
  "platform": "WEB",
  "webSubPlatform": "WEB_BROWSER",
  "appVersion": "2.3000.1043857760",
  "browser": ["WaSphere", "Chrome", "120.0.0"]
}
```

Note the appVersion is *fresh* (newer than the values quoted in Baileys issue #2679), so a stale *version string*
is unlikely to be the blocker. **The `WEB` platform fingerprint is the prime suspect**, and the 6.7.21 pin is why
platform handling is outdated.

---

## Bug 1 — CRITICAL: fresh registration rejected with 405; QR never served — **FIXED 2026-12-07 (v1.3.0)**

**Where:** `packages/wa-server` — the Baileys socket creation call (`makeWASocket({...})` config). In the running
image this is compiled under `/app/dist`; in the source tree, locate the socket config the dashboard session
manager passes to Baileys.

**Current state:** Baileys pinned at **6.7.21** in wa-server's package.json; custom browser array
`["WaSphere","Chrome","120.0.0"]` → resolves to platform `WEB` + `webSubPlatform: WEB_BROWSER` — the fingerprint
WhatsApp now refuses for new pairings.

**Fix steps:**

1. `package.json`: pin `"@whiskeysockets/baileys": "6.7.24"` (the final 6.x release, dist-tag `legacy`,
   published 2026-07-29 — same-day release alongside 7.0.0-rc14, so it carries the 405-era fixes). Rebuild.
2. In the `makeWASocket` config, **replace the custom browser array with a preset**:
   `browser: Browsers.macOS('Chrome')` (pattern from Baileys PR #2365; Baileys README also documents
   `Browsers.ubuntu('My App')` for QR flows and `Browsers.macOS('Desktop')` for desktop emulation).
   Do **not** keep a hand-rolled `[brand, "Chrome", "120.0.0"]` array — that is what produces the rejected
   `WEB`/`WEB_BROWSER` fingerprint.
3. Keep/verify the live WA Web version fetch in the socket init (issue #2679/#2485 pattern). Our build already
   declares a fresh appVersion, so preserve whatever fetch path produces it through the upgrade.
4. Add 405-specific handling: when a disconnect with code **405** arrives during registration, set an explicit
   session state (e.g. `client_outdated`) with an actionable error message, instead of looping on
   `retryCount` until `failed`. A retry loop can never fix a fingerprint rejection — only a rebuild can.
5. Rebuild the wa-server image, redeploy, then re-pair the `eptw` session (fresh QR scan required).

**Acceptance criteria:**

- `docker compose build wa-server` succeeds with the new pin.
- After deploy: logout → re-init → **QR IS served** (dashboard shows it; phone is prompted).
- Phone scan → session state reaches `connected`.
- Test send → HTTP 200, message arrives.
- Container restart → reconnects without 405.
- If 405 persists with 6.7.24 + preset: upgrade to **7.0.0-rc14** and apply the breaking-change migration
  (https://whiskey.so/migrate-latest).

> **RESOLVED 2026-12-07:** v1.3.0 (Codex patch, released 2026-12-07) fixed pairing — `eptw` re-paired
> successfully (QR served, scan accepted, session `connected`). Marked FIXED; keep for root-cause reference.

---

## Bug 4 — CRITICAL: half-open socket after reconnect — **RESOLVED IN SOURCE 2026-12-09**

**Resolution.** WA Server requires an acknowledged WhatsApp IQ ping before publishing
`connected` on an open socket. It then checks every 20 seconds with an 8-second reply
deadline. A failed probe ends the current socket and triggers the existing reconnect
backoff using the saved credentials. The session reports `disconnected` during backoff
and `failed` if the retry budget is exhausted. The probe measures the peer's response
directly, independently of Baileys' optional initialization-query log messages.

**Found:** 2026-12-01 (first occurrence), recurred **2026-12-08** (twice same morning: ~07:16Z and again later).

**What happens:** the TCP socket to WhatsApp goes **half-open** after an automatic Baileys reconnect:

1. Reconnect loop: `Disconnected — code: 408` / `428 "Precondition Required"` → Baileys reconnects, logs
   `connected to WA`, `13 pre-keys found on server` (looks healthy).
2. **~1 minute later**: `init queries Timed Out` (Baileys Boom 408) — the socket send() returned success but the
   peer never answered; the server-side never responds to the login IQ batch.
3. wa-server *keeps running* on the dead socket. Dashboard/API still show the session `connected`.
4. **Every send now returns HTTP 500** (`UNKNOWN SERVER ERROR` from the send endpoint) while the UI says
   connected. Recovery is only by restarting the wa-server container; a new process reconnects cleanly.

Evidence pattern from live logs (2026-12-08 UTC):

```
Connection Terminated            (client-side close)
reconnecting... / connected to WA / 13 pre-keys found on server
init queries Timed Out           <- wedge begins here
send API -> HTTP 500 UNKNOWN SERVER ERROR (all sends)
```

**Why it matters:** silent full outage of WhatsApp sending with a "connected" dashboard. WaSphere's own health
reporting cannot detect it, and callers (our HSE reminder blasts) see 500s only.

**Suspected cause (upstream-level):** the auto-reconnect path can land the socket in a state where the
initial login IQ batch (`init queries`) is written to a socket whose peer is gone (NAT/CF idle timeout,
half-open TCP). Baileys treats the un-acked login batch as a Boom 408 timeout but the wa-server layer does not
surface the failure or kill the session — so nothing triggers a proper reconnection and the socket stays
"connected" but dead. Reconnects immediately after `408`/`428` disconnects are the trigger window.

**Suggested fixes (wa-server level):**

1. Treat `init queries Timed Out` (or any Boom **408** on the login IQ batch) as a **fatal connection error**:
   destroy the socket and force a full reconnect — do not keep the session in `connected`.
2. Add an outbound **canary/heartbeat**: on reconnect completion, send a presence update or read-receipt no-op;
   if it times out within N seconds, mark the session `stale` and reconnect from scratch.
3. Surface socket-wedge state via the send endpoint: a 500 caused by "connected but socket dead" should return
   **503/529** with an actionable error (`session socket stale — reconnecting`) so callers can distinguish it
   from real internal errors (see Bug 2's fix).
4. Optionally: TCP keepalive tuning on the socket (`keepAliveInterval` ≪ typical NAT/CF idle timeouts) so
   half-open sockets are detected by the OS instead of hanging for minutes.

**Operational stopgap in place (2026-12-08, not a code fix):** a watchdog on the host (systemd user timer,
15 min) tails wa-server logs for the wedge signatures (`init queries` timeouts / `Disconnected … 408|428`),
canary-sends via the public API, restarts the container via Portainer on failure, and reports.
This was the stopgap before the source fix.

---

## Bug 2 — MEDIUM: send API returns bare HTTP 500 when the session is dead — **RESOLVED IN SOURCE 2026-12-09**

**Resolution.** WA Server sends return HTTP 503 with `SESSION_NOT_CONNECTED` and session
diagnostics when the Baileys socket is unavailable, including during a send. When a
request times out and the socket still acknowledges its probe, the response is HTTP 503
with `WA_REQUEST_TIMEOUT`. An unknown session returns 404. Unexpected internal errors
continue through the standard error handler.

**Evidence:** the 01 Dec blast attempt got 3 consecutive `HTTP 500` responses (no useful body) while the session
was dead; the caller had no way to distinguish "internal error" from "session not connected".
**2026-12-08 update:** the wedge in Bug 4 produces the same bare 500s — callers **cannot distinguish**
"session dead" (restart fixes it) from "app bug" (restart does not). We now have to restart containers to
troubleshoot our own bugs — please fix.

**Fix:** when the target session's state is not `connected` (or its socket is stale per Bug 4), the send
endpoint should return **409/503** with a JSON error such as
`{"error":"session eptw not connected (state: failed)"}` or
`{"error":"session eptw socket stale — reconnecting"}`. Keep 500 for genuine internal faults.

---

## Bug 3 — MINOR: session-state observability — **RESOLVED IN SOURCE 2026-12-09**

**Resolution.** Session list and detail return `status`, `retryCount`, `lastError`,
`lastDisconnectReason`, `lastDisconnectCode`, `lastDisconnectAt` and `lastSocketAckAt`
as available. A successful reconnect resets the retry count and active error, and keeps
the last disconnect reason, code and time for diagnosis.

- While the session was dead (logs looping 405s), the API still reported state `connecting`.
- During the Bug-4 wedge the API reports `connected` while sends all fail — the most misleading state of all.
- Fix: expose the last disconnect in the session payload — e.g. `state`, `lastError`, `lastDisconnectCode`,
  `lastLoginIqAck`, `retryCount` — and report a truthful value (`failed` / `stale`) instead of a looping
  `connecting` or a wedged `connected`. This would have cut diagnosis time on both incidents significantly.

---

## Repro

**Bug 1 (historical):**

1. `POST /sessions/eptw/logout` (old creds clear fine).
2. `POST /sessions` with `{"id":"eptw"}` to re-init.
3. Watch wa-server logs: `not logged in, attempting registration...` →
   `Disconnected — code: 405, Method Not Allowed` within ~1 second.
4. Dashboard shows `failed`; QR is never generated; the phone is never prompted.

**Bug 4 (production incident):** hard to reproduce deterministically — trigger is a reconnect right after a
`408`/`428` disconnect. Seen on 2026-12-01 and twice on 2026-12-08. Watch for
`connected to WA` + `13 pre-keys found on server` followed within ~1 min by `init queries Timed Out` while
sends return 500. That combination = wedged.

**Regression coverage.** Simulated sockets verify the initial acknowledgement gate, loss of
heartbeat replies, recovery on a replacement socket, retry exhaustion, late results from
superseded sockets and structured send errors. Live WhatsApp verification remains pending.

---

## Environment facts (for the rebuild)

- Host: PCM0267; compose project `/home/hse/docker-compose/projects/wasphere`
  (services `wa-server`, `dashboard-api`, `dashboard-ui`; monorepo build contexts `packages/*/Dockerfile`).
- Running wa-server image was locally built ~2026-11-12; `@whiskeysockets/baileys` pinned `6.7.21`
  (v1.3.0 build 2026-12-07 — verify which pin the new image carries when rebuilding).
- The source tree previously used for the build was a non-git drop-in release tree (cleaned after the build).
  Fixes should be made in this fork and deployed via the release-ZIP workflow.
- The `eptw` session auth state is empty after the clean logout → after the fix lands, a **fresh QR pairing is
  required**.
- API access: dashboard proxy path `/workspaces/<workspace>/proxy/api/...` with Bearer key (unchanged by this fix;
  no secrets in this file).

---

## Ruled out during diagnosis

- **Not the phone** — stale linked-device entry already removed; linked-device slots fine; phone never receives
  a pairing prompt (server rejects before QR exists).
- **Not a number ban** — the number works elsewhere; the rejection is specific to this client fingerprint.
- **Not corrupted/stale creds** — full logout wiped them; failure reproduced from a clean state.

---

## References (Baileys upstream)

- Issue **#2370** — "405 Connection Failure on new device pairing": reaches
  `connected to WA → attempting registration` → instant 405, no QR. Affects v6.7.21. **Exact match to our logs.**
- Issue **#2107** + PR **#2365** (`fix/405-platform-macos`) — WhatsApp rejects the **WEB platform** handshake;
  switching the platform fingerprint to **macOS** resolves the 405s.
- Issue **#2679** — stale version blocks registration/login with 405; fix = pass the live WA Web version
  (`fetchLatestWaWebVersion`) into `makeWASocket`.
- Issue **#2485** — outdated version strings hardcoded in library defaults → 405 during initial handshake;
  override with a verified current version.
- npm dist-tags: `latest` = **7.0.0-rc14** (2026-07-29, **breaking changes** — migration:
  https://whiskey.so/migrate-latest); `legacy` = **6.7.24** (2026-07-29, drop-in upgrade target).
- Docs: https://baileys.wiki (SocketConfig, BrowsersMap type aliases).

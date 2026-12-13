# LetShare

Browser-first cross-device sharing for files, images, clipboard text, and short messages.

[English](./README.md) | [简体中文](./README.zh-CN.md)

- Production: [letshare.fun](https://letshare.fun)
- Android: [Google Play](https://play.google.com/store/apps/details?id=fun.letshare.app)

## Current Stable Release

`v3.5.6` is the current stable release, published on July 29, 2026.

This release includes the transfer reliability update: 10-minute background server retention, relay resume hardening, direct-to-disk receive improvements, PWA asset cleanup fixes, and corrected P2P fallback status to avoid showing a disconnect toast before the initial DataChannel connection has ever opened.

Release baseline:

| Surface | Reference |
| --- | --- |
| Frontend | `0126bee` |
| Backend | `ec8ef1c` |

![LetShare desktop preview](documents/googleplay/pc-images/green.png)

## Why LetShare

Moving files between your own devices is still more annoying than it should be.

- AirDrop is excellent inside the Apple ecosystem, but it does not cover iPhone to Android, Android to PC, or other mixed-device workflows.
- Cloud drives and chat apps add upload time, login friction, storage management, link cleanup, and often leave a third-party copy behind.
- LAN sharing tools often require an app install, the same Wi-Fi network, or manual IP and port setup.
- Pure WebRTC transfer is fast when it connects, but NAT, mobile networks, corporate firewalls, and browser tab suspension can break direct P2P.
- Large files need predictable behavior: users should know whether the sender is using direct P2P or the public relay.

LetShare focuses on the missing middle: open a room in the browser, connect another device by QR code or link, then choose the transfer route that fits the current network.

## Features

| Area | What it does |
| --- | --- |
| Cross-device sharing | Share files, images, clipboard text, and chat-style file messages between devices. |
| Sender-controlled route | Choose direct P2P when it works, or public relay when the current network needs it. |
| Browser-first use | Works in modern desktop and mobile browsers, with PWA support. |
| Android build | The web app can be packaged through Capacitor for Android. |
| Relay limits | Free public relay transfers are capped at 50 MB. PRO relay transfers can exceed 50 MB up to the configured 3 GB ceiling. |
| Local persistence | Chat file messages and received file metadata use browser storage where supported. |

## Transfer Modes

| Mode | Best for | Route | Limits and notes |
| --- | --- | --- | --- |
| P2P WebRTC | Nearby devices, same LAN, or networks where direct peer connection succeeds | Browser to browser through WebRTC DataChannel | No LetShare relay file-size gate. Practical limits come from browser memory, device storage, and network stability. |
| Public relay | Networks where P2P fails, cross-network transfer, or sender-selected server route | Sender to LetShare WebSocket relay to receiver | Free relay transfers are capped at 50 MB. PRO relay transfers can exceed 50 MB up to 3 GB. |
| Ably/global signaling | Room discovery and signaling where the default global path works best | Signaling only | Ably is not the binary file relay path. Large public-relay transfer requires the Custom WebSocket provider. |

Relay transfers are forwarded during the active session. LetShare is not a cloud-drive product and should not be treated as durable file storage.

## Typical Workflow

1. Open [letshare.fun](https://letshare.fun) on the sending device.
2. Open the same room on the receiving device by QR code or link.
3. Choose the route on the sender side: P2P for direct transfer, or public relay when the network needs it.
4. Send text, images, or files and watch transfer progress in the browser.

## Privacy and Security Boundaries

LetShare reduces unnecessary cloud upload and account friction, but the trust boundary depends on the selected route.

- P2P transfer sends file data directly between browsers after signaling.
- Public relay transfer forwards chunks through the LetShare WebSocket server during the active transfer.
- The relay service enforces the free/PRO size gate from server-side authorization, not just from UI state.
- The app uses browser crypto and signed peer messaging primitives in its connection layer.
- Files are not intended to be retained by the relay as a storage service.

Do not treat public relay transfer as the same privacy model as pure P2P. If you need the strictest path, use P2P when it connects.

## Supported Platforms

| Platform | Status |
| --- | --- |
| Chrome, Edge, Firefox, Safari | Supported on current modern versions |
| iOS/iPadOS | Supported through the browser/PWA path |
| Android | Supported through browser/PWA and Capacitor Android app |
| Windows, macOS, Linux | Supported through modern desktop browsers |

The UI includes English, Simplified Chinese, Bahasa Melayu, and Indonesian translations.

## Tech Stack

| Area | Stack |
| --- | --- |
| Frontend | React 18, TypeScript, Vite |
| UI/state | Material UI, MobX |
| P2P | WebRTC DataChannels |
| Signaling/relay | Ably provider and custom Go WebSocket server |
| PWA | vite-plugin-pwa |
| Mobile | Capacitor Android |
| Backend | Go 1.24, Gin, Gorilla WebSocket |

## Local Development

This repository uses `pnpm`.

```bash
pnpm install
pnpm dev
```

Frontend commands:

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start the Vite development server |
| `pnpm test` | Run the TypeScript test suite under `tests/*.test.ts` |
| `pnpm test:unit` | Run focused file-message unit tests |
| `pnpm test:e2e` | Run focused file-message end-to-end tests |
| `pnpm build` | Type-check, build to `docs/`, fix dotfiles, and generate `version.json` |
| `pnpm preview` | Preview the production build locally |

Backend commands:

```bash
cd server
go mod download
go test ./internal/... -count=1
go run ./cmd/server
```

Local CI helper:

```bash
node scripts/ci-local.cjs --frontend
node scripts/ci-local.cjs --backend
```

The custom WebSocket server provides room coordination, signaling, and server-relayed file transfer. Production relay limits are configured on the backend; the current public relay model is free up to 50 MB and PRO up to 3 GB.

## Android Build

```bash
pnpm app-create
pnpm app
pnpm app-start
```

`pnpm app-create` adds the Android platform, `pnpm app` builds and syncs the web app into Capacitor, and `pnpm app-start` opens the project in Android Studio.

## Project Structure

| Path | Purpose |
| --- | --- |
| `src/` | React application, connection providers, chat/file-transfer UI, state, and i18n |
| `server/` | Go WebSocket backend and relay service |
| `tests/` | Node/tsx tests for file messaging and storage behavior |
| `docs/` | GitHub Pages production build output |
| `documents/` | Store assets, screenshots, and supporting documents |
| `scripts/` | Build, cleanup, version, CI, and deployment helper scripts |
| `android/` | Capacitor Android project |
| `Harness/` | Agent workflow scaffold, task history, and project notes |

## Deployment Notes

| Surface | Notes |
| --- | --- |
| Frontend (mainland) | Geo-DNS sends `letshare.fun` to Aliyun CDN (kunluncan) → **ECS nginx origin** (`/var/www/letshare`, port 80; spare 18081). Nginx template: `scripts/letshare-static.nginx.conf`. |
| Frontend (overseas) | Geo-DNS sends `letshare.fun` to GitHub Pages (`liweny16.github.io`, serves `docs/` on `main`). |
| Backend | Go binary via `scripts/deploy.cjs --backend`; systemd service on ECS (`:443` TLS, `:8080` HTTP→HTTPS redirect, `:3478` TURN). Nginx owns `:80` for CDN origin — never 301 there (CDN would follow and loop). |
| CDN refresh | `deploy.cjs` calls Aliyun `RefreshObjectCaches` when `ALIYUN_ACCESS_KEY_ID`/`ALIYUN_ACCESS_KEY_SECRET` env are set; otherwise refresh `https://letshare.fun/` manually in the console. |
| Compression | nginx serves the precompressed `.gz` siblings with `gzip_static always` (`scripts/letshare-static.nginx.conf`); `always` is required because the CDN fetches without `Accept-Encoding`. Existing CDN cache objects must be refreshed once after enabling it (CDN is owned by a separate account; use the console or a valid AK), while new hashed assets are compressed automatically. `deploy.cjs` warms the meeting chunk and its static dependency closure through the CDN after a frontend deploy (`--no-warm` skips). |
| Meeting assets | The meeting route lazy-loads the Excalidraw board, the minutes end screen and the parked caption panels; only the room shell and shared MUI/i18n chunks load on entry. Keep heavy panel imports dynamic. |
| TURN relay | Embedded `pion/turn` inside the Go backend — see "TURN (voice/video relay)" below. |
| Versioning | For app or service-worker changes, bump `package.json` and `src/app/libs/mobx/mobx.ts`; the build regenerates `docs/version.json` and stamps the same build id into the served HTML (`<meta name="letshare-build">`). The page compares the two and, on mismatch, shows a non-blocking prompt offering to reload; that reload unregisters the service worker and clears all caches. Nothing auto-reloads during calls or transfers. |
| Active sessions | Version checks keep the mounted page active — a new build is announced by prompt only, never by an automatic reload. Service-worker updates wait for existing clients to close; navigation HTML uses NetworkFirst with a three-second cached fallback. Do not restore automatic foreground reloads, which interrupt selections, transfers and calls. |

### AI meeting minutes with server-side ASR and Gemini

Any meeting participant can start AI meeting minutes. Other members receive the shared results by default and may independently stop or resume receiving minutes and transcription results without affecting anyone else. Published meeting audio remains controlled by each participant's microphone setting. The client and server currently disable live captions.

- The SFU decodes each meeting publisher's Opus RTP to 16 kHz mono PCM. Voice activity detection trims silence for each publisher. Each bounded Somni ASR request contains audio from one publisher, whose meeting identity labels the transcript.
- One active receiving member coordinates the shared meeting thread. The app produces a discussion note when it has about 220 meaningful characters or after 60 seconds with new meaningful speech, with at least 20 seconds between automatic requests. Single-character and filler-only ASR results are discarded. The live view shows the scrollable thread without a meeting overview. Any receiving participant can request full minutes with **Summarize now**; the meeting also requests them when it ends. The result is shared with receiving participants and can be exported as Markdown.
- A **去提问 AI 助手** action switches to the existing private chat and selects a pinned **会议助手** contact.
- The assistant is a chat contact, not a meeting member or SFU participant. Its answers are generated from the current meeting's summary and recent transcript only, stream back to the asking user only, and are intentionally short. It cannot read other private chats or other meetings.
- Summaries use the fixed server-side model `gemini-3.5-flash-lite` (Gemini, via an OpenAI-compatible gateway) through the protected meeting WebSocket. The API key stays in the server environment and is never sent to clients. Rate-limit and 5xx responses get a bounded retry.
- On the LetShare server, audio is kept only in bounded in-memory buffers for the duration of a batch; it is not written to disk or logs. Transcript text is relayed in memory; each participant's browser saves its own local minutes copy.

Server environment:

- Text model (fixed Gemini): `MEETING_AI_BASE_URL` (default `https://api.fullive.xyz/v1`), `MEETING_AI_API_KEY`, `MEETING_AI_MODEL=gemini-3.5-flash-lite`. The equivalent `SOMNI_LLM_*` names are accepted as fallbacks.
- `MEETING_AI_ENABLED=false` hard-disables summaries; when unset, a configured model key enables them. `MEETING_AI_BILLING_DISABLED` defaults to true and is an operator attestation, not a provider-side guarantee.
- `MEETING_ASR_STREAM_HTTP_BASE`, `MEETING_ASR_STREAM_WS_BASE`, `MEETING_ASR_STREAM_EMAIL`, `MEETING_ASR_STREAM_PASSWORD`, plus optional login/device/timezone fields. The equivalent `SOMNI_ASR_*` names are accepted as fallbacks. Never commit the account or password.

The AI path has bounded input/output, per-connection throttling, a bounded concurrency limit, a bounded waiting queue, and a **2,000-request per-process hourly safety limit**. The counter resets on restart and is not shared across instances; it is not a durable quota or a provider-side billing control.

### Standard Release Flow

One command after bumping the version:

```bash
node scripts/deploy.cjs --frontend
```

Automated steps: Vite build → deploy `docs/` to the ECS nginx origin (**mainland live in ~1 min**) → CDN directory refresh (if keys set) → commit + push `docs/` artifacts (**overseas GitHub Pages live in ~2–3 min**) → health checks. `--no-sync-docs` skips the git artifact sync; `--no-build` skips the build.

Backend only (no frontend changes):

```bash
node scripts/deploy.cjs --backend
```

### TURN relay (configured WebRTC paths)

In the custom-server deployment, ordinary one-to-one audio calls use the public LetShare SFU: each browser publishes and subscribes over separate WebRTC connections to the ECS. Signaling uses the existing WebSocket. Media can reach the SFU directly or through the configured TURN relay, including TURN over TCP when UDP is unavailable. New and rebuilt connections use the latest fetched TURN configuration. The embedded relay currently listens on UDP/TCP 3478; TURN over TLS on port 443 is not included.

Other WebRTC paths can still use the embedded TURN relay (`internal/turnserver`, `pion/turn/v2`) when configured. Short-lived TURN credentials are issued by `GET /api/turn-credentials` (RFC 5766 use-auth-secret, shared HMAC logic in `internal/turnauth`).

Production checklist:

1. Set the env var `LETSHARE_TURN_SECRET` (any long random string; never commit it).
2. Edit `server/configs/production.yaml` `turn.public_ip` to the server's public IP.
3. Before upgrading, allow `3478/udp` and `3478/tcp` for TURN/STUN and `49160-51207/udp` for the relay in the firewall, security group and any container port mappings. If only the previous range is open, set `LETSHARE_TURN_RELAY_PORT_MAX=49200` until you can expand it.
4. Restart the backend; verify `curl https://<host>/api/turn-credentials` returns `ice_servers` (not 404).

When TURN is disabled (`turn.enabled: false`), the endpoint returns 404 and clients use STUN and direct ICE candidates. Calls can still start, but clients that cannot reach the SFU directly have no relay fallback.

Local E2E (two isolated browser clients through the local SFU; set `LETSHARE_E2E_FORCE_RELAY=1` to require the embedded TURN relay):

```bash
pnpm test:e2e:call
```

### Shared media bandwidth

Set `server.egress_bps` or `LETSHARE_SERVER_EGRESS_BPS` to the server's outbound budget in bits per second. The default is 3,000,000. Zero disables global adaptation. Deploy the server and frontend together so publishers receive the new limits.

Every 100 ms the SFU samples outgoing datagrams across rooms. On Linux it also samples the busiest non-loopback interface over 500 ms windows. It uses the larger rate to avoid counting the same traffic twice. Other platforms use the SFU measurement alone. WebSocket joins receive the current pressure level in their initial snapshot. Subsequent changes use `meeting:bandwidth`.

| Smoothed usage | Microphone bitrate ceiling | Camera and screen share |
| --- | --- | --- |
| Below 70% | Existing room and network rules | Existing local limits |
| 70% | 16 kbit/s | 1.2 Mbit/s divided by outgoing copies |
| 85% | 12 kbit/s | 500 kbit/s divided by outgoing copies |
| 95% | 10 kbit/s, or 8 kbit/s if open microphones × other members reaches 90 | 200 kbit/s divided by outgoing copies |

The video estimates use the number of visible sources and recipients per meeting, with a 24 kbit/s minimum target before applying stricter local limits. Severe bursts bypass smoothing. A join requests extra headroom for three seconds on busy links. Recovery requires eight stable seconds per step and allows for the overhead of returning to smaller packets.

At the two highest pressure levels the SFU can combine compatible adjacent 20 ms Opus frames using [RFC 6716 packet framing](https://www.rfc-editor.org/rfc/rfc6716.html#section-3.2) and honors [RFC 7587 maximum packet duration](https://www.rfc-editor.org/rfc/rfc7587.html#section-6.1). The last frame flushes after a 32 ms timer if a partner never arrives. Meeting recording receives the original packets. No speaker is selected for muting. The controller cannot reserve capacity at the ISP or force a browser to honor its encoder target.

### Local 20-person voice capacity checks

With 20 publishers and 380 subscriptions, collecting both UDP and TCP relay candidates can use 800 allocations on one network interface. The previous range had 41 ports. The new 2,048-port pool leaves space for overlapping connections during network changes. Adjust `turn.relay_port_min` and `turn.relay_port_max` to match your deployment.

Run the following commands from `server/` with Go dependencies cached. Both tests use local sockets. They read capacity settings from the repository and do not require a running backend.

```bash
go test ./internal/handler -run '^TestTwentyConcurrentMeetingAdmissions$' -count=5
go test -tags voice_capacity ./internal/sfu -run '^TestVoiceCapacity(ViaTURN)?$' -v -count=1 -timeout 5m
go test -tags voice_capacity ./internal/sfu -run '^TestVoicePressure(ViaTURN)?$' -v -count=1 -timeout 5m
```

The first test checks concurrent WebSocket joins and each participant's roster. The second checks media delivery over direct ICE, then forces ten clients through TURN over UDP and ten over TCP. It sends synthetic 16 kbit/s speech payloads with two active speakers for six seconds and three for four seconds. After connection setup, a shared 3 Mbit/s limit with 150 ms of burst credit applies to IPv4/UDP packets leaving the SFU, including encrypted media, RTCP and ICE. TURN client encapsulation, signaling, video and public network conditions are outside this measurement.

The pressure tests start six simultaneous speakers in a 15-member room and five in a 20-member room. They model a 100 ms encoder response delay and count original frames at every listener, including frames carried in combined packets. The TURN pressure test repeats the 20-member case through the local relay.

### Targeted call audio recovery regression (Windows)

`pnpm test:e2e:call-audio-repair` uses installed Edge and Chrome in visible, isolated profiles. It checks both directions with synthetic microphone audio, actual SFU signaling, received samples, playback track replacement, and subscriber recovery. Browser audio is muted during the test; this does not check physical speakers or a Singapore–China route. The test closes one native subscriber PC and emits its connection-state notification to trigger recovery.

Start the test backend in a separate PowerShell terminal from the repository root (ports 27771 and TURN 3478 must be free, with relay ports 49160–51207/udp available). Use this machine's active LAN IPv4 for the advertised SFU/relay address; a loopback address can leave forced-relay ICE checks unable to reach the SFU's interface-bound sockets. TURN listener URLs remain local to the fixture.

```powershell
$env:MODE = "local"
$env:LETSHARE_SERVER_PORT = "27771"
$env:SERVER_AUTH_SECRET = "call-repair-local" # local fixture only
Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress
$env:LETSHARE_TURN_PUBLIC_IP = "192.168.1.20" # replace with this machine's active LAN IPv4
Set-Location server
go run ./cmd/server
```

Start the frontend in another PowerShell terminal from the repository root:

```powershell
$env:LETSHARE_DEV_BACKEND_HTTP = "http://127.0.0.1:27771"
pnpm exec vite --host 127.0.0.1 --port 27772 --strictPort
```

Run the regression from a third terminal. The test expects these local services and removes only its own temporary browser profiles:

```powershell
$env:LETSHARE_E2E_FORCE_RELAY = "0"
pnpm test:e2e:call-audio-repair
$env:LETSHARE_E2E_FORCE_RELAY = "1"
pnpm test:e2e:call-audio-repair
```

Results and screenshots are written under `Harness/wf-browser/runs/call-audio-repair/`. Stop the two local services after testing. Repeated runs may exhaust the small local relay range while allocations expire; restart only the test backend before a fresh run if allocation errors occur.

## Known Constraints

- File-transfer P2P and legacy direct WebRTC paths depend on NAT traversal, browser support, and network policy. Ordinary pure-audio calls use the SFU with the configured TURN UDP/TCP fallback; TURN/TLS 443 and regional media failover require additional infrastructure.
- Public relay transfer requires the Custom WebSocket provider; Ably is signaling only.
- Free public relay transfers above 50 MB are rejected by the backend.
- PRO authorization for relay transfer is evaluated by server-side token state.
- Very large browser transfers can still be constrained by memory, storage, tab suspension, and mobile OS behavior.
- The repository currently does not include a root `LICENSE` file. The backend folder contains [server/LICENSE](./server/LICENSE).

## Contributing

Bug reports and focused pull requests are welcome. Please include reproduction steps for transfer bugs, especially:

- selected route: P2P or public relay;
- provider mode: auto, Ably, or Custom WebSocket;
- file size;
- browser and operating system;
- whether the sender had PRO active for relay transfers above 50 MB.

## Links

- Production site: [https://letshare.fun](https://letshare.fun)
- Android app: [Google Play](https://play.google.com/store/apps/details?id=fun.letshare.app)
- Issues: [GitHub Issues](https://github.com/LiWeny16/LetShare/issues)
- Contact: [hello@letshare.fun](mailto:hello@letshare.fun)

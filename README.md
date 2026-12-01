# deskpro-webcall

A two-person browser video call, built from the WebRTC samples
[getUserMedia demo](https://github.com/webrtc/samples/tree/gh-pages/src/content/getusermedia/gum),
for running as a web app on a Cisco Desk Pro (or any modern browser).

- `public/`: the page. The camera and mic come from `getUserMedia`. The call uses an `RTCPeerConnection` with "perfect negotiation" (no glare when both sides start at once).
- `server.js`: Node standard library only, no `npm install`. It serves `public/` over HTTPS and relays signaling (SDP and ICE candidates) between the two peers in a room. It uses Server-Sent Events plus POST, not WebSockets.
- `scripts/make-cert.sh`: creates a local CA and a server certificate. `getUserMedia` needs HTTPS.

## Camera check (GitHub Pages)

https://marcelinevpq.github.io/deskpro-webcall/ serves `index.html` from the repo root. It's a single
page that asks for the camera and mic as soon as it loads, shows the local preview, and prints any
error on screen. Open it on the Desk Pro first to see whether the WebEngine exposes the camera and
mic at all, before you set up the call server. You don't need your own certificate, because GitHub
Pages already serves it over HTTPS.

## Run

```bash
scripts/make-cert.sh <server-lan-ip>          # once; regenerate if the IP changes
node server.js                                  # https://<server-lan-ip>:8443
```

Open `https://<server-lan-ip>:8443` on two devices. On each one, press **Open camera** and then **Call**, using the same room name.

**Calls across networks or NAT:** with no ICE servers configured, calls only connect on the same LAN or routed network. To call across NAT, give the server STUN, or STUN plus TURN, servers:

```bash
ICE_SERVERS='[{"urls":"stun:stun.example.org:3478"}]' node server.js
```

## Load it on the Desk Pro

> **Unverified:** I haven't confirmed that RoomOS's WebEngine grants camera and mic to an arbitrary web app.
> Cisco's [Web Engine best practices](https://help.webex.com/en-us/article/pdybr5/Best-practices-for-using-the-Web-Engine)
> says joining WebRTC calls on meeting platforms through a web app is not supported. A
> [community thread](https://community.cisco.com/t5/unified-communications-infrastructure/onprem-webrtc-with-deskpro-roomkit/m-p/4552164)
> (2021, RoomOS 10, unofficial) mentions camera and microphone toggles under `WebEngine Features`.
> Check this on the device and update this section with what you find.

1. **Turn on the web engine.** In the device web UI, go to Settings → Configurations and set `WebEngine Mode: On`.
2. **Trust the CA.** Upload `certs/ca.pem` under Security → Certificate Authorities. Without it, the WebEngine rejects the self-signed server certificate.
3. **Allow camera and mic, if your RoomOS has the setting.** Look under `WebEngine` → `Features` for camera or microphone settings and set them to On.
4. **Open the page.**
   - Quick test from the xAPI or device console: `xCommand UserInterface WebView Display Url: "https://<server-lan-ip>:8443"`
   - Permanent button: add a Web App in Control Hub (Devices → the device → Web apps) or in the UI Extensions Editor, with the same URL.
5. **Debug.** Set `WebEngine RemoteDebugging: On` and inspect the page from desktop Chrome. Turn it off afterwards.

**What the page reports:** if the device blocks the camera or mic, the page shows `NotAllowedError` or `NotFoundError`. If the camera works but the two sides can't connect, it shows `Call failed: no media path`, which means you need ICE servers (see above).

## Limits

- Two people per room. A third person gets "room full".
- Rooms exist only in server memory. Restarting the server drops any calls in progress.
- Anyone who can reach the server can join any room. Keep it on a trusted network.

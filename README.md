# deskpro-webcall

A simple two-party WebRTC video call between a **Cisco Desk Pro** (RoomOS WebEngine) and a laptop
browser. Both sides open the same GitHub Pages site, enter the same room ID, and connect
peer-to-peer. It uses no frameworks, and you don't need to run a server.

**Site:** https://marcelinevpq.github.io/deskpro-webcall/
**Camera check:** https://marcelinevpq.github.io/deskpro-webcall/check.html (Phase 1: confirmed
on a Desk Pro that the WebEngine gives web pages the camera and microphone through `getUserMedia`)

Derived from the WebRTC samples
[getUserMedia demo](https://github.com/webrtc/samples/tree/gh-pages/src/content/getusermedia/gum)
(see `LICENSE-webrtc-samples.md`).

## Make a call

1. On the Desk Pro, open the site. For example, run this from the xAPI or console:
   `xCommand UserInterface WebView Display Url: "https://marcelinevpq.github.io/deskpro-webcall/"`
   Or add it as a Web App in Control Hub or the UI Extensions Editor so it gets a permanent button.
2. On the laptop, open the same URL in Chrome, Edge or Firefox.
3. On both, enter the **same room ID** (at least 6 characters) and press **Join**.
4. The page connects on its own. Use **Mute** and **Hang up** during the call. **Diagnostics** opens the
   side panel.

To fill in the room ID, add `?room=<id>` to the URL. That's handy for a Desk Pro Web App button.

Use headphones on the laptop. The two devices in one room will feed back otherwise.

## How it works

- **Media:** `getUserMedia({video: true, audio: true})` feeds one `RTCPeerConnection` per call. Media
  goes directly between the two devices.
- **Signaling** (`assets/app.js`): it goes through an ntfy-compatible HTTP publish/subscribe relay, by default
  the free public [ntfy.sh](https://ntfy.sh). Each side receives with an `EventSource` on
  `{relay}/{topic}/sse` and sends by `POST`ing to `{relay}/{topic}`.
  - The **topic** is a hash of the room ID.
  - **Every message is encrypted** (AES-GCM, with the key derived from the room ID by PBKDF2). ntfy.sh keeps
    messages for about 12 hours, but all it ever sees is unreadable ciphertext. The room ID is effectively a
    password, so make it hard to guess.
  - Messages are split into chunks of up to 3000 characters, because ntfy.sh turns message bodies over
    4096 bytes into file attachments. They are not compressed, because `CompressionStream('deflate-raw')`
    throws an error on Chromium older than 103, which the RoomOS WebEngine may be running.
  - **Fallback when the stream fails:** if the event stream never connects, the page checks `{relay}/v1/health`.
    - If it can't reach the relay at all, it says on screen that the relay is blocked on this network.
    - If the relay is reachable, it switches to polling `{relay}/{topic}/json?poll=1&since=<time>`: every 2.5 s
      while a call is being set up, and every 5 s during a call. `?transport=poll` forces polling.
    - The Desk Pro needed this: its event stream to ntfy.sh never connected.
  - **Relay check:** the relay sends each side's own messages back to it. Getting that echo proves signaling
    works end to end; if it doesn't arrive, the page says so on screen.
  - Room IDs are **case-insensitive**, and both screens show a 4-character **room code** derived from the
    room ID. If the codes differ, the room IDs differ.
- **Call setup** has no collisions: each side announces itself with `hello`, repeated with growing gaps
  while it is alone in the room. The side with the lower random
  id sends the offer, and the other side answers. Offers and answers include their ICE candidates
  (non-trickle), so a call takes about 4 relay messages per side. A `bye` goes out on hang-up.
- **Room limit:** two people per room. A third person is ignored while a call is live, and that shows in the event log.

## URL options

| Option | Default | Purpose |
| --- | --- | --- |
| `room=<id>` | (empty) | Fill in the room ID |
| `signal=<url>` | `https://ntfy.sh` | Signaling relay, e.g. your own `server.js` (see below) |
| `stun=<url,url>` or `stun=none` | `stun:stun.l.google.com:19302` | STUN servers |
| `turn=<url>&user=<u>&pass=<p>` | none | TURN relay, for networks where direct media can't get through |
| `transport=poll` | (stream, falls back on its own) | Force polling instead of the event stream |
| `v=<anything>` | — | Ignored by the page. Changing it makes a device that cached an old copy load a fresh one |

## Diagnostics

The **Diagnostics** panel shows:
- room, your id and the peer's id, signaling state and relay, ICE servers in use;
- the local camera and mic (device label, live or ended, muted);
- connection, ICE, gathering and signaling states;
- the selected ICE candidate pair (type, protocol, address), RTT and available bandwidth;
- for each direction: codec, resolution and fps, bitrate, packet loss, jitter, dropped frames, and what limits quality.

The **event log** lists every signaling message and state change. Errors appear on screen in red,
because the Desk Pro has no visible console.

| What you see | Likely cause |
| --- | --- |
| "Waiting for the other side (room code XXXX)" on both | The room codes differ, so the room IDs differ. The relay itself is working |
| Stuck on "Checking signaling..." or "Signaling not delivering" | The relay is reachable but its event stream doesn't reach this device (a proxy or firewall buffers or blocks it). Try another network, or a self-hosted relay |
| "Signaling send failed" | This device can't POST to the relay: it's blocked, or the error text says why |
| "different version of this page", or a version older than expected in the top-right corner | That device has an old cached copy. The Desk Pro WebEngine keeps pages cached: open the URL with a new `?v=` value, e.g. `.../deskpro-webcall/?v=4` |
| "Signaling relay blocked" | The health check can't reach the relay from this device. Get ntfy.sh allowed on that network, or run your own relay |
| "Failed: no media path" | The two devices can't reach each other directly. Add a TURN server (`?turn=`), or check firewalls between the Desk Pro VLAN and the laptop |
| Selected pair shows `relay` | Media is going through TURN (it works, but adds latency) |
| Selected pair shows `.local` addresses | The browser hid its real IP behind an mDNS name. Firefox does this. Across subnets, the Desk Pro may not resolve it; STUN or TURN gives other candidates |

## Self-hosted relay (optional)

If ntfy.sh is blocked by a firewall, or you'd rather keep signaling on your own network, run the bundled
relay. It's Node standard library only, with no `npm install`. It speaks the same small subset of the ntfy
protocol and also serves the page.

```bash
scripts/make-cert.sh <server-lan-ip>     # once; then upload certs/ca.pem to the Desk Pro as a trusted CA
node server.js                            # https://<server-lan-ip>:8443
```

Open `https://<server-lan-ip>:8443/?signal=https://<server-lan-ip>:8443` on both sides, or use the
GitHub Pages URL with the same `?signal=` parameter. The laptop also has to trust `certs/ca.pem`.

## Tests

`tests/run-e2e.sh` runs two headless Firefox sessions with a fake camera and mic. They join the same room
and the script checks that both connect, both receive video, mute and unmute work, and hang-up reaches the
other side.

```bash
tests/run-e2e.sh          # through the local server.js relay
tests/run-e2e.sh ntfy     # through ntfy.sh with the default STUN server
tests/run-e2e.sh poll     # through ntfy.sh, polling forced
tests/run-e2e.sh fallback # local relay with a broken event stream: the page must switch to polling
```

It needs Node, Firefox and geckodriver.

## Limits

- Two people per room. If the call drops, press Hang up and Join again on both sides.
- Anyone who knows the room ID can join that room.
- ntfy.sh is a free public service with rate limits. A call uses only a handful of messages.

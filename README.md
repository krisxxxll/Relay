# Relay

Relay is a browser-based app for private one-to-one messages, voice calls, video calls, and screen sharing. Everyone gets a personal ID the first time they visit. Visitors need only the HTTPS link and a supported browser.

## Host for free from your browser

The site operator needs free GitHub and Cloudflare accounts. The dashboard handles deployment, so the operator can follow these steps without installing software or creating an API key.

1. Extract the ZIP. Create an empty GitHub repository, then use **Add file → Upload files**. Drag in the extracted `relay` folder’s **contents**, preserving `public/` and `src/`. Confirm that `wrangler.jsonc` is at the repository root beside those folders and that `public/_headers` was uploaded. Commit to the default branch. The repository can be private. [GitHub upload instructions](https://docs.github.com/en/repositories/working-with-files/managing-files/adding-a-file-to-a-repository)
2. In [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), choose **Create application**, import the repository, and authorize Cloudflare to read it. Use the **Workers** Git integration. [Cloudflare dashboard instructions](https://developers.cloudflare.com/workers/get-started/dashboard/)
3. Use **relay-communication** as the Worker name. If that name is already in use in your Cloudflare account, change the `name` in `wrangler.jsonc` and use the same name in Cloudflare. Keep the root directory at the repository root, leave the build command empty, and set the deploy command to `npx --yes wrangler@4.173.1 deploy`. You can disable preview builds. Deploy on the Workers Free plan. The included migration creates the SQLite-backed Durable Object. [Workers Builds settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) · [Free plan limits](https://developers.cloudflare.com/durable-objects/platform/pricing/)
4. Open the **workers.dev** HTTPS URL shown by Cloudflare. Share that same URL with the people you want to connect with. To handle reports, set up report review below.

For a cross-network check, open the deployed URL on a computer and a phone using cellular data. Copy the phone’s ID, send it a friend request from the computer, and accept on the phone. Send a message from each device, then try a call. On desktop, use **Share screen** and select a screen, window, or tab in the browser picker. If the friends list shows both devices online but the peer connection fails, try the TURN configuration below.

## Run locally

If you already have Node.js and npm for development, extract the ZIP, open a terminal in the `relay` folder, and run:

```sh
npx --yes wrangler@4.173.1 dev --local
```

Open the loopback URL printed by Wrangler, typically `http://localhost:8787`. Use a private window or another browser profile for the second ID. For two devices on different networks, use the deployed HTTPS URL. Local state is stored in `.wrangler/`.

## Calls and browser support

Accepting a call opens it with microphone and camera off. Click **Mic**, **Camera**, or **Share screen** to start each feature. End the call or click the active control again to stop that stream. If the browser blocks audio playback, click **Play call audio**. Text remains available during the call. Screen capture options depend on the browser and operating system. On phones without a browser screen picker, users can still receive a screen share and use supported call controls. [Browser screen-capture support](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia#browser_compatibility)

## TURN for restricted networks

Relay uses public STUN servers by default. Some combinations of carrier networks, VPNs, and firewalls need a TURN relay. If you have a public server, you can run the open-source coturn server there. TURN needs an internet-reachable host and bandwidth, so its availability and cost depend on where you run it.

Enable `use-auth-secret` in coturn, set a strong `static-auth-secret`, and configure a realm, public address, and listener and relay ports appropriate to your server. Configure TLS if you provide a `turns:` URL. Then open the Worker’s **Settings → Variables and Secrets** and add these runtime settings.

| Name | Type | Value |
| --- | --- | --- |
| `TURN_URLS` | Text | Comma-separated URLs such as `turn:turn.example.org:3478?transport=udp,turns:turn.example.org:5349?transport=tcp` |
| `TURN_SHARED_SECRET` | Secret | The matching coturn `static-auth-secret` |

Save and deploy the settings, then have both participants reload. Relay supplies signed, time-limited TURN credentials to connected browsers. The shared secret stays on the server. [coturn configuration reference](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf) · [Cloudflare runtime secrets](https://developers.cloudflare.com/workers/configuration/secrets/#via-the-dashboard)

## Review reports

The **Manage contact** menu lets a visitor disconnect, block, or submit a report. A report contains the two IDs, the reason entered, and a timestamp. It is saved for the site operator without automatically banning the reported ID. The operator should set a unique, randomly generated `REPORT_REVIEW_TOKEN` of at least 24 characters as a Cloudflare runtime secret. [Add a runtime secret](https://developers.cloudflare.com/workers/configuration/secrets/#via-the-dashboard)

To review reports without installing a client, open the deployed site, open the browser’s developer console, and enter this code. Paste the token only into the prompt so it stays out of console command history.

```js
const token = prompt('Report review token');
if (token) {
  const response = await fetch('/admin/reports', {
    headers: { Authorization: 'Bearer ' + token }
  });
  if (response.ok) console.table((await response.json()).reports);
  else console.log('Report review returned HTTP ' + response.status);
}
```

The endpoint returns up to 100 recent reports. Pass `?before=<timestamp>` using the oldest row’s timestamp in milliseconds to see earlier reports. Keep the token private.

## What stays where

- Each browser profile saves its ID and a private random credential for that site. The server verifies the credential against a stored hash. Share the public ID only. Clearing site data or switching browsers gives you a new ID.
- Friend requests, accepted contacts, blocks, and submitted reports are kept in SQLite. The WebSocket service handles presence, calling, and exchanging WebRTC connection details. Its connection and registration rate limits use the source IP.
- Messages travel over a WebRTC data channel. Audio, camera, and screen streams use encrypted WebRTC media. Peers may learn one another’s public IP addresses on direct connections. Each browser retains up to 160 recent messages per contact. Both people must be online for delivery. Pending messages stay in the sender’s browser until the peer connection can deliver them.

## Verification

Local HTTPS tests in two isolated Chrome sessions covered stable IDs, rejected impersonation, friend requests, two-way text and media, tab sharing, permission denial, call teardown, reconnection, blocking, and report review. The tests used simulated camera and microphone inputs and exercised the browser’s native tab-capture path. The Worker passed Wrangler’s deployment dry run. Test two actual networks and any configured TURN relay once you have a live HTTPS URL.

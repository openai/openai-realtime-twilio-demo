# OpenAI Realtime API with Twilio Quickstart

Combine OpenAI's Realtime API and Twilio's phone calling capability to build an AI calling assistant.

<img width="1728" alt="Call assistant showing a transcript and manual get_weather replies" src="https://github.com/user-attachments/assets/d3c8dcce-b339-410c-85ca-864a8e0fc326" />

## Try it offline first

Use Node.js 22.13 or later. Run each block in a separate terminal from the repository root.

```sh
cd websocket-server
npm ci
npm test
npm run demo
```

```sh
cd webapp
npm ci
npm run dev -- --hostname 127.0.0.1
```

Open [the offline demo](http://127.0.0.1:3000/?demo=1). Click **Start**, then **Interrupt** within five seconds. Click **Tool**, submit a time in the function panel and click **End**. Save a different voice and reload to check that the settings survive a reconnect.

The simulator uses the real bridge with scripted peers, silent PCMU frames and a mock reservation lookup on loopback port 8083. No phone, account, microphone, tunnel or API key is needed. You won't hear speech. These checks exercise event handling and playback accounting. Call quality, latency and billing still need validation with a real integration.

## Run the CI checks locally

Both packages use strict TypeScript and ES modules. Keep executable source, tests and configuration in `.ts` or `.tsx` files. PostCSS reads its plugin list from [postcss.config.json](webapp/postcss.config.json).

Node runs the bridge's TypeScript files directly during development, tests and the offline demo. The scripts use `--experimental-strip-types` for compatibility with Node 22.13 through 22.17. Node 22.18 and newer LTS releases enable type stripping by default. Use explicit `.ts` extensions for relative imports and run `npm run typecheck` to check types.

For production, `npm run build` rewrites those extensions and places the ESM modules and TwiML template in `dist/` for `npm start`. Generated JavaScript stays out of Git.

GitHub Actions builds both packages and runs the tests on pull requests, merge queue entries and pushes to `main`. From the repository root with Node.js 22, run the following in one terminal. Leave loopback ports 3000 and 8783 free for Playwright.

```sh
cd websocket-server
npm ci
npm test

cd ../webapp
npm ci
npm run build
npx playwright install --only-shell chromium
npm run test:e2e
```

On Linux, add `--with-deps` to the Playwright install command if browser libraries are missing. Rebuild the web app after changing application code. Playwright starts and stops the production web app and simulator automatically.

`npm test` builds the bridge, type-checks the simulator and tests, and exercises the compiled entry point with Node. The gateway test sends a signed webhook and streams audio over local WebSockets to a simulated Realtime server. Chromium tests cover interruption, hangup, tool replies, tab handoff, reconnects and saved settings. The setup checklist uses simulated phone numbers and tunnel responses. No secrets or external calls are required to run the tests. On failure, CI keeps Playwright screenshots and traces for seven days. To inspect a downloaded trace, run `npx playwright show-trace path/to/trace.zip` from `webapp`.

## Overview

The demo connects Twilio to `gpt-realtime-2.1` over a [Realtime WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=realtime). It forwards 8 kHz mono G.711 μ-law audio (`audio/pcmu`) in both directions. Server voice activity detection commits caller turns for [`gpt-transcribe`](https://developers.openai.com/api/reference/resources/realtime/client-events#session.update) and interrupts assistant playback when the caller starts speaking. Set the voice before the first assistant reply. Later voice changes apply to the next call.

If your checkout still sends `OpenAI-Beta: realtime=v1`, update to `main` for the [Realtime API migration](https://github.com/openai/openai-realtime-twilio-demo/pull/16). OpenAI has [retired the preview model and beta interface](https://developers.openai.com/api/docs/deprecations). Before taking live calls, check your existing configuration against [live setup](#live-setup).

The Next.js app (`webapp`) lets you configure calls and read transcripts. The bridge (`websocket-server`) listens on two ports. Forward only the Twilio gateway on port 8081 through ngrok. Keep the operator controls on port 8082 and the web app on port 3000 private.

```mermaid
flowchart TD
    twilio[Twilio] <-->|"HTTPS POST /twiml<br/>WSS /call"| tunnel[ngrok]
    subgraph local["Your machine"]
        app["Next.js app (port 3000)"] <-->|"Private port 8082<br/>WS /logs<br/>HTTP GET /tools"| bridge["WebSocket bridge"]
    end
    tunnel <-->|"Port 8081"| bridge
    bridge <-->|"WSS /v1/realtime"| api["OpenAI Realtime API"]
```

For each incoming call, the bridge returns [TwiML](websocket-server/src/twiml.xml) that tells Twilio where to stream audio. It replaces `{{WS_URL}}` with `wss://<your-ngrok-host>/call`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Connected</Say>
  <Connect>
    <Stream url="{{WS_URL}}" />
  </Connect>
  <Say>Disconnected</Say>
</Response>
```

The live demo supports one call and one local operator. A second call is rejected while the first is active. The latest browser tab controls the panel. Saved settings live in the bridge process and reset when it restarts. A panel reconnect clears the displayed transcript and drafts to avoid mixing callers, then restores pending caller rows and manual tools.

Audio waits up to five seconds for the server to confirm the required session configuration. The bridge stops the call if the buffer fills or setup fails. Each outbound media chunk covers at most 40 ms. On interruption, the bridge clears queued audio and retains only the duration confirmed by [Twilio playback marks](https://www.twilio.com/docs/voice/media-streams/websocket-messages). This conservative estimate can omit audio played before a delayed acknowledgement. A transcript marked interrupted cannot be aligned exactly to the words heard.

Twilio timestamps do not travel with the samples sent to Realtime. When both the media timestamps and the time between arrivals show at least 20 ms of missing audio, the bridge prepends up to one second of μ-law silence to the next frame. This preserves pauses for turn detection without guessing the missing words. Padding counts toward the startup buffer and can increase billed audio. It cannot recover lost speech or end a turn before the next frame arrives.

### Life of a phone call

1. After [live setup](#live-setup), the browser connects to `ws://127.0.0.1:8082/logs` for control messages and transcripts.
2. When someone calls your Twilio number, Twilio sends a signed HTTPS POST to `https://<your-ngrok-host>/twiml`.
3. Twilio follows the TwiML instructions and opens a bidirectional WebSocket to `wss://<your-ngrok-host>/call`.
4. The bridge connects to the Realtime API, sends audio in both directions and forwards transcript and tool events to the browser.

### Function Calling

Choose the backend tool `get_weather_from_coords` for automatic weather lookups. For other tools, including the `get_weather` template in the screenshot, enter the result in the panel.

The bridge requests one follow-up response after all tools in a turn have returned. Unanswered tools time out after 30 seconds. If the caller interrupts, the bridge discards outstanding replies for that turn.

## Live setup

Live calls use paid services. Use a dedicated development account and a number you control. This example is intended for local development.

1. Stop any running offline demo and web app so port 3000 is free. Run `npm ci` in both packages. In each package, copy `.env.example` to `.env` if you don't already have one.
2. In `webapp/.env`, set `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`. In `websocket-server/.env`, set `OPENAI_API_KEY` and the same `TWILIO_AUTH_TOKEN` for [Twilio signature validation](https://www.twilio.com/docs/voice/media-streams#communicate-with-twilios-media-servers).
3. Run `ngrok http 127.0.0.1:8081` in a separate terminal. Only tunnel port 8081. Keep the web app, control panel and simulator private.
4. **Before starting the bridge**, set `PUBLIC_URL` in `websocket-server/.env` to the HTTPS origin ngrok gives you, such as `https://example.ngrok.app`. Leave off `/twiml`. If the origin changes, update `PUBLIC_URL`, restart the bridge and update the webhook.
5. In separate terminals, run `npm run dev` in `websocket-server` and `npm run dev -- --hostname 127.0.0.1` in `webapp`.
6. Open the [live setup checklist](http://127.0.0.1:3000/). Check the tunnel and confirm the selected number before clicking **Update Webhook**. This changes where Twilio routes incoming calls to that number. The webhook must use HTTP POST to `PUBLIC_URL/twiml`, for example `https://example.ngrok.app/twiml`.
7. Once the checklist confirms the routing, click **Let's go!** and save settings before calling. Verify caller and assistant transcripts, interruption during playback, manual and backend tools, and clean hangup. Measure time to first audio, interruption latency and [audio and transcription costs](https://developers.openai.com/api/docs/guides/realtime-costs) separately.

For deployment, add operator authentication and authorization, rate limits, per-call isolation and a privacy review. The loopback control panel assumes a trusted machine.

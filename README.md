# OpenAI Realtime API with Twilio Quickstart

Combine OpenAI's Realtime API and Twilio's phone calling capability to build an AI calling assistant.

<img width="1728" alt="Screenshot 2024-12-18 at 4 59 30 PM" src="https://github.com/user-attachments/assets/d3c8dcce-b339-410c-85ca-864a8e0fc326" />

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

GitHub Actions builds both packages and runs the tests on pull requests, merge queue entries and pushes to `main`. From the repository root with Node.js 22, run the following in one terminal. Leave loopback ports 3000 and 8783 free for Playwright.

```sh
cd websocket-server
npm ci
npm run build
npm test

cd ../webapp
npm ci
npm run build
npx playwright install --only-shell chromium
npm run test:e2e
```

On Linux, add `--with-deps` to the Playwright install command if browser libraries are missing. Rebuild the web app after changing application code. Playwright starts and stops the production web app and simulator automatically.

The gateway test sends a signed webhook and streams audio over local WebSockets to a simulated Realtime server. Chromium tests cover interruption, hangup, tool replies, tab handoff, reconnects and saved settings. The setup checklist uses simulated phone numbers and tunnel responses. No secrets or external calls are required to run the tests. On failure, CI keeps Playwright screenshots and traces for seven days. To inspect a downloaded trace, run `npx playwright show-trace path/to/trace.zip` from `webapp`.

## Overview

The demo connects Twilio to `gpt-realtime-2.1` over a [Realtime WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=realtime). It forwards 8 kHz mono G.711 μ-law audio (`audio/pcmu`) in both directions. Server voice activity detection commits caller turns for [`gpt-transcribe`](https://developers.openai.com/api/reference/resources/realtime/client-events#session.update) and interrupts assistant playback when the caller starts speaking. Set the voice before the first assistant reply. Later voice changes apply to the next call.

The demo has two parts.

1. `webapp`: NextJS app to serve as a frontend for call configuration and transcripts
2. `websocket-server`: Express backend that handles connection from Twilio, connects it to the Realtime API, and forwards messages to the frontend
<img width="1514" alt="Screenshot 2024-12-20 at 10 32 40 AM" src="https://github.com/user-attachments/assets/61d39b88-4861-4b6f-bfe2-796957ab5476" />

Twilio uses TwiML (a form of XML) to specify how to handle a phone call. When a call comes in we tell Twilio to start a bi-directional stream to our backend, where we forward messages between the call and the Realtime API. (`{{WS_URL}}` is replaced with our websocket endpoint.)

```xml
<!-- TwiML to start a bi-directional stream-->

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

Setup

1. We run ngrok to make our server reachable by Twilio
1. We set the Twilio webhook to our ngrok address
1. Frontend connects to the private control socket (`ws://127.0.0.1:8082/logs`), ready for a call

Call

1. Call is placed to Twilio-managed number
1. Twilio sends a signed POST to the webhook (`https://[your_backend]/twiml`) for TwiML instructions
1. Twilio opens a bi-directional stream to the backend (`wss://[your_backend]/call`)
1. The backend connects to the Realtime API, and starts forwarding messages:
   - between Twilio and the Realtime API
   - between the frontend and the Realtime API

### Function Calling

The server runs the weather tool and accepts manual replies for custom functions in the panel. It requests one follow-up response after all tools in a turn have returned. Unanswered tools time out after 30 seconds. If the caller interrupts, outstanding replies for that turn are discarded.

## Live setup

Live calls use paid services. Use a dedicated development account and a number you control. This example is intended for local development.

1. Install dependencies in both packages as above. Copy each package’s `.env.example` to `.env`.
2. In `webapp/.env`, set `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`. In `websocket-server/.env`, set `OPENAI_API_KEY` and the same `TWILIO_AUTH_TOKEN` for [Twilio signature validation](https://www.twilio.com/docs/voice/media-streams#communicate-with-twilios-media-servers).
3. Run `ngrok http 127.0.0.1:8081` and set `PUBLIC_URL` in `websocket-server/.env` to the exact public HTTPS origin, such as `https://example.ngrok.app`. Restart the bridge when the origin changes. Only tunnel port 8081. Keep the Next.js app, control panel and simulator private.
4. Run `npm run dev` in `websocket-server` and `npm run dev -- --hostname 127.0.0.1` in `webapp`. Open [the live setup checklist](http://127.0.0.1:3000/). Configure the number to send a POST to `PUBLIC_URL/twiml`. The **Update Webhook** button changes the selected number's incoming call routing.
5. Save settings before calling. Verify caller and assistant transcripts, interruption during playback, manual and backend tools, and clean hangup. Measure time to first audio, interruption latency and [audio and transcription costs](https://developers.openai.com/api/docs/guides/realtime-costs) separately.

For deployment, add operator authentication and authorization, rate limits, per-call isolation and a privacy review. The loopback control panel assumes a trusted machine.

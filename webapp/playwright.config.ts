import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:3000";
const demoPort = "8783";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: !!process.env.CI,
  // The bridge has a single active call and a single controlling tab.
  workers: 1,
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      command: "npm run demo",
      cwd: "../websocket-server",
      env: { DEMO_PORT: demoPort, DEMO_HOLD_PLAYBACK: "1" },
      port: Number(demoPort),
    },
    {
      command: "npm start -- --hostname 127.0.0.1 --port 3000",
      env: { DEMO_PORT: demoPort, TWILIO_ACCOUNT_SID: "", TWILIO_AUTH_TOKEN: "" },
      url: baseURL,
    },
  ],
});

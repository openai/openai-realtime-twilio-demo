import { expect, test } from "@playwright/test";

test("the setup instructions and final button are reachable on a small screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.route("/api/twilio", (route) => route.fulfill({ json: { credentialsSet: false } }));
  await page.goto("/");

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Setup Checklist" })).toBeInViewport();
  const proceed = dialog.getByRole("button", { name: "Let's go!" });
  await proceed.scrollIntoViewIfNeeded();
  await expect(proceed).toBeInViewport({ ratio: 1 });
});

test("setup waits for POST routing on the selected number, even after a successful update", async ({ page }) => {
  const publicUrl = "https://tunnel.invalid";
  const voiceUrl = publicUrl + "/twiml";
  const numbers = "/api/twilio/numbers";
  let confirmed = false;

  // Exercise the live checklist without contacting Twilio or changing a real number.
  await page.route("/api/twilio", (route) => route.fulfill({ json: { credentialsSet: true } }));
  await page.route("http://127.0.0.1:8081/public-url", (route) => route.fulfill({ json: { publicUrl } }));
  await page.route(publicUrl + "/public-url", (route) => route.fulfill({ json: { publicUrl } }));
  await page.route(numbers, (route) => {
    const selected = {
      sid: "PN2", friendlyName: "Reservations", voiceUrl,
      voiceMethod: confirmed ? "POST" : "GET",
    };
    if (route.request().method() === "POST") {
      return route.fulfill({ json: { ...selected, voiceMethod: "POST" } });
    }
    return route.fulfill({
      json: [
        { sid: "PN1", friendlyName: "Reception", voiceUrl, voiceMethod: "POST" },
        selected,
      ],
    });
  });

  await page.goto("/");
  const proceed = page.getByRole("button", { name: "Let's go!" });
  await expect(proceed).toBeEnabled();
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "Reservations" }).click();
  await expect(proceed).toBeDisabled();

  const update = page.waitForRequest((req) => req.url().endsWith(numbers) && req.method() === "POST");
  await page.getByRole("button", { name: "Update Webhook" }).click();
  expect((await update).postDataJSON()).toEqual({ phoneNumberSid: "PN2", voiceUrl });
  await page.waitForResponse((res) => res.url().endsWith(numbers) && res.request().method() === "GET");
  await expect(proceed).toBeDisabled();
  confirmed = true;
  await expect(proceed).toBeEnabled();
});

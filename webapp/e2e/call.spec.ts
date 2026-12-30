import { expect, test, type Page } from "@playwright/test";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const greeting = "Of course. Let me find your reservation. What name is it under?";

async function endCall(page: Page) {
  await button(page, "End").click();
  await expect(page.getByText("Ready to simulate a call")).toBeVisible();
  await expect(button(page, "End")).toBeDisabled();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/?demo=1");
  await expect(button(page, "Start")).toBeEnabled();
  // A failed test can leave a call running after its browser disconnects.
  if (await button(page, "End").isEnabled()) {
    await endCall(page);
    await page.reload();
    await expect(button(page, "Start")).toBeEnabled();
  }
  await expect(page.getByText("No messages yet")).toBeVisible();
});

test("interrupting playback replaces the unheard reply and a new call clears history", async ({ page }) => {
  await expect(button(page, "Interrupt")).toBeDisabled();
  await button(page, "Start").click();
  await expect(page.getByText("Simulation running")).toBeVisible();
  await expect(page.getByText("Can you help me check a reservation?")).toBeVisible();
  await expect(page.getByText(greeting)).toBeVisible();

  await button(page, "Interrupt").click();
  await expect(page.getByText("Interrupted", { exact: true })).toBeVisible();
  await expect(page.getByText(greeting)).toHaveCount(0);
  await expect(page.getByText("Wait, I have the reference number.")).toBeVisible();
  await expect(page.getByText("Go ahead. I’m listening.")).toBeVisible();
  await endCall(page);
  await expect(button(page, "Tool")).toBeDisabled();

  await button(page, "Start").click();
  await expect(page.getByText(greeting)).toBeVisible();
  await expect(page.getByText("Wait, I have the reference number.")).toHaveCount(0);
  await expect(page.getByText("Interrupted", { exact: true })).toHaveCount(0);
  await endCall(page);
});

test("reconnecting restores a pending tool without the draft or caller history", async ({ page }) => {
  await button(page, "Start").click();
  await button(page, "Tool").click();
  await expect(page.getByText("It’s DEMO-42. Can you confirm the time?")).toBeVisible();
  const answer = page.getByPlaceholder("Enter response");
  await answer.fill("Unsent draft");
  await page.reload();

  await expect(page.getByText("Simulation running")).toBeVisible();
  await expect(page.getByText("Can you help me check a reservation?")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "lookup_reservation" })).toBeVisible();
  await expect(page.getByText('{"reference":"DEMO-42"}', { exact: true })).toBeVisible();
  await expect(page.getByText("Pending", { exact: true })).toBeVisible();
  await expect(answer).toHaveValue("");
  await expect(button(page, "Submit Response")).toBeDisabled();
  await answer.fill("7:30 PM");
  await button(page, "Submit Response").click();

  await expect(page.getByText("Completed", { exact: true })).toBeVisible();
  await expect(answer).toHaveCount(0);
  await expect(page.getByText("Function call response: 7:30 PM")).toBeVisible();
  await expect(page.getByText("Thanks, I received the tool result.")).toBeVisible();
  await endCall(page);
});

test("only the newest tab can control the call and an interruption retires the tool", async ({ page, context }) => {
  await button(page, "Start").click();
  await button(page, "Tool").click();
  await page.getByPlaceholder("Enter response").fill("Stale answer");

  const operator = await context.newPage();
  await operator.goto("/?demo=1");
  await expect(page.getByText("Control moved to another tab. Reload to reconnect.")).toBeVisible();
  await expect(button(page, "Submit Response")).toBeDisabled();
  await expect(button(page, "End")).toBeDisabled();
  await expect(operator.getByPlaceholder("Enter response")).toHaveValue("");
  await button(operator, "Interrupt").click();
  await expect(operator.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(button(operator, "Submit Response")).toHaveCount(0);
  await expect(operator.getByText("Go ahead. I’m listening.")).toBeVisible();
  await endCall(operator);
});

test("keyboard focus stays visible when forced colors suppress focus rings", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.getByPlaceholder("Enter instructions").press("Tab");
  const picker = page.getByRole("combobox");
  await expect(picker).toBeFocused();
  await expect(picker).not.toHaveCSS("outline-style", "none");
});

test("the panel discovers backend tools", async ({ page }) => {
  await button(page, "Add Tool").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: /get_weather_from_coords/ }).click();
  await expect(dialog.getByPlaceholder("Enter tool JSON schema")).toHaveValue(/"latitude"/);
  await button(page, "Cancel").click();
  await expect(dialog).toHaveCount(0);
});

test("every built-in voice persists with the saved instructions after reload", async ({ page }) => {
  const picker = page.getByRole("combobox");
  const instructions = page.getByPlaceholder("Enter instructions");
  const voices = [
    "alloy", "ash", "ballad", "cedar", "coral", "echo", "marin", "sage", "shimmer", "verse",
  ];

  for (const voice of voices) {
    await picker.click();
    await expect(page.getByRole("option")).toHaveText(voices);
    await page.getByRole("option", { name: voice, exact: true }).click();
    await instructions.fill(`Use ${voice}.`);
    await button(page, "Save Configuration").click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await instructions.fill("An unsaved edit");
    await expect(page.getByText("Not saved", { exact: true })).toBeVisible();

    await page.reload();
    await expect(picker).toHaveText(voice);
    await expect(instructions).toHaveValue(`Use ${voice}.`);
    await expect(button(page, "Save Configuration")).toBeDisabled();
  }
});

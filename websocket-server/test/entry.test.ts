import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = new URL("../dist/", import.meta.url);

test("the compiled gateway can load TwiML without a source checkout", async (t) => {
  // Stay under the package so Node can resolve dependencies, but omit src/.
  const root = mkdtempSync(join(import.meta.dirname, "production "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(dist, join(root, "dist"), { recursive: true });
  const entry = pathToFileURL(join(root, "dist", "server.js"));
  const { createGateway }: typeof import("../src/server.ts") = await import(entry.href);
  const gateway = createGateway("https://example.invalid", "fixture", "fixture");
  assert.equal(gateway.listening, false);
});

test("plain Node runs the compiled bridge from another directory", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "bridge entry "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("server.js", dist));
  const paths = [entry];
  // Windows can require elevated privileges to create a symlink.
  if (process.platform !== "win32") {
    const link = join(cwd, "linked server.js");
    symlinkSync(entry, link);
    paths.push(link);
  }
  for (const path of paths) {
    // Fail at config validation before binding ports or using credentials.
    const result = spawnSync(process.execPath, [path], {
      cwd,
      env: { ...process.env, PUBLIC_URL: "http://invalid.example", TWILIO_AUTH_TOKEN: "", OPENAI_API_KEY: "" },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, path);
    assert.match(result.stderr, /Error: Set PUBLIC_URL to an HTTPS origin/);
  }
});

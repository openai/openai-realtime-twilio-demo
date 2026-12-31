import { copyFileSync } from "node:fs";

copyFileSync(
  new URL("../src/twiml.xml", import.meta.url),
  new URL("../dist/twiml.xml", import.meta.url)
);

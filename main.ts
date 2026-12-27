import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = ["/bot/PREDICTED.json", join(here, "PREDICTED.json"), "PREDICTED.json"];
const source = candidates.find((path) => existsSync(path));
if (!source) {
  throw new Error("PREDICTED.json not found");
}

mkdirSync("/output", { recursive: true, mode: 0o755 });
copyFileSync(source, "/output/PREDICTED.json");
chmodSync("/output/PREDICTED.json", 0o644);

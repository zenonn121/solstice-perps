import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseArgs, helpText } from "../config.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("CLI", () => {
  it("parses --dry-run --once --help", () => {
    assert.deepEqual(parseArgs(["--dry-run", "--once"]), { help: false, dryRun: true, once: true });
    assert.equal(parseArgs(["--help"]).help, true);
    assert.match(helpText(), /Solstice Perps/);
  });

  it("prints help and exits 0", () => {
    const result = spawnSync(process.execPath, [join(root, "bot.mjs"), "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /--dry-run/);
  });
});

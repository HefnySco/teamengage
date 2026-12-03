import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { execFileSync } from "node:child_process";

test("the CLI prints a converted value and its unit", () => {
  const out = execFileSync(process.execPath, ["unitconv.js", "time", "120", "minutes", "hours"], {
    encoding: "utf8",
  });
  assert.equal(out.trim(), "2 hours");
});

test("the CLI refuses a missing argument", () => {
  assert.throws(() => execFileSync(process.execPath, ["unitconv.js", "time"], { stdio: "pipe" }));
});

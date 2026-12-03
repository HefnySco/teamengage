import test from "node:test";
import assert from "node:assert/strict";
import { convert, converterNames } from "../src/converters/index.js";

test("time conversion uses seconds as its base", async () => {
  assert.equal(await convert("time", 90, "minutes", "seconds"), 5400);
  assert.equal(await convert("time", 2, "hours", "minutes"), 120);
});

test("the dynamic loader finds the seed time converter", async () => {
  assert.ok((await converterNames()).includes("time"));
});

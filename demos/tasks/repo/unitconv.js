#!/usr/bin/env node
import console from "node:console";
import process from "node:process";
import { convert, converterNames } from "./src/converters/index.js";
import { formatNumber } from "./src/format.js";

function usage() {
  console.error("usage: unitconv <kind> <value> <from-unit> <to-unit>");
  console.error("example: unitconv time 90 minutes hours");
}

const [kind, valueText, fromUnit, toUnit] = process.argv.slice(2);
if (!kind || !valueText || !fromUnit || !toUnit) {
  usage();
  process.exit(2);
}

const value = Number(valueText);
if (!Number.isFinite(value)) {
  console.error(`unitconv: '${valueText}' is not a number`);
  process.exit(2);
}

try {
  const result = await convert(kind, value, fromUnit, toUnit);
  console.log(`${formatNumber(result)} ${toUnit}`);
} catch (error) {
  const names = await converterNames().catch(() => []);
  console.error(`unitconv: ${error.message}${names.length ? ` (kinds: ${names.join(", ")})` : ""}`);
  process.exit(1);
}

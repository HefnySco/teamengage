import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export async function loadConverters() {
  const files = readdirSync(here, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js") && entry.name !== "index.js")
    .map((entry) => entry.name)
    .sort();
  const converters = {};
  for (const file of files) {
    const module = await import(pathToFileURL(join(here, file)).href);
    const converter = module.default;
    if (!converter?.name) throw new Error(`converter file '${file}' has no default converter`);
    converters[converter.name] = converter;
  }
  return converters;
}

export async function converterNames() {
  return Object.keys(await loadConverters()).sort();
}

export async function convert(kind, value, fromUnit, toUnit) {
  const converters = await loadConverters();
  const converter = converters[kind];
  if (!converter) throw new Error(`unknown conversion kind '${kind}'`);
  const from = converter.units[fromUnit];
  const to = converter.units[toUnit];
  if (!from) throw new Error(`unknown ${kind} unit '${fromUnit}'`);
  if (!to) throw new Error(`unknown ${kind} unit '${toUnit}'`);
  return to.fromBase(from.toBase(value));
}

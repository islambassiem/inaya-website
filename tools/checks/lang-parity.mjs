#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRE_ALL = process.argv.includes("--require=all");
const registry = JSON.parse(readFileSync(join(ROOT, "src", "data", "pages.json"), "utf8"));
const published = registry.pages.filter((page) => page.env !== "staging");

const errors = [];
const mirror = (src) => src.replace(/^src\/pages\//, "src/pages/en/");

const declared = new Set();
for (const page of published) {
    if (!page.en) {
        if (REQUIRE_ALL) errors.push(`${page.id}: no English block`);
        continue;
    }
    for (const field of ["title", "description", "src"]) {
        if (typeof page.en[field] !== "string" || page.en[field].trim() === "") {
            errors.push(`${page.id}: en.${field} is missing`);
        }
    }
    if (page.en.src) {
        if (page.en.src !== mirror(page.src)) {
            errors.push(`${page.id}: en.src "${page.en.src}" does not mirror "${page.src}"`);
        }
        if (declared.has(page.en.src)) errors.push(`${page.id}: duplicate en.src "${page.en.src}"`);
        declared.add(page.en.src);
        if (!existsSync(join(ROOT, page.en.src))) errors.push(`${page.id}: en.src does not exist: ${page.en.src}`);
    }
}

const enRoot = join(ROOT, "src", "pages", "en");
const walk = (dir) =>
    existsSync(dir)
        ? readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
              entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
          )
        : [];
for (const absolute of walk(enRoot).filter((file) => file.endsWith(".html"))) {
    const rel = relative(ROOT, absolute).split(sep).join("/");
    if (!declared.has(rel)) errors.push(`orphan English source: ${rel}`);
}

if (errors.length > 0) {
    console.error(`[lang-parity] FAILED with ${errors.length} error(s):`);
    for (const message of errors) console.error(`  error ${message}`);
    process.exit(1);
}
const pairs = published.filter((page) => page.en).length;
console.log(
    `[lang-parity] ${pairs}/${published.length} pair(s) complete — every en.src mirrors the Arabic source` +
        (REQUIRE_ALL ? " (strict)" : ""),
);

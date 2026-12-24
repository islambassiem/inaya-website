#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const idioms = JSON.parse(readFileSync(join(ROOT, "tools", "checks", "dir-idioms.json"), "utf8")).idioms;
const read = (file) => (existsSync(join(ROOT, file)) ? readFileSync(join(ROOT, file), "utf8") : "");
const direction = read("src/styles/30-components/direction.css");

const errors = [];
for (const idiom of idioms) {
    if (idiom.rtl && idiom.rtlFile && !read(idiom.rtlFile).includes(idiom.rtl)) {
        errors.push(`${idiom.id}: RTL source "${idiom.rtl}" is missing from ${idiom.rtlFile}`);
    }
    const ltrFile = idiom.ltrFile || "src/styles/30-components/direction.css";
    const source = ltrFile === "src/styles/30-components/direction.css" ? direction : read(ltrFile);
    if (!source.includes(idiom.ltr)) {
        errors.push(`${idiom.id}: missing LTR counterpart "${idiom.ltr}" in ${ltrFile}`);
    }
}

if (errors.length > 0) {
    console.error(`[dir-parity] FAILED with ${errors.length} error(s):`);
    for (const message of errors) console.error(`  error ${message}`);
    process.exit(1);
}
console.log(`[dir-parity] ${idioms.length} direction idiom(s) — every RTL source and its :dir(ltr) mirror`);

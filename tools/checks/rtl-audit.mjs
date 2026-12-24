#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STYLES = join(ROOT, "src", "styles");
const ALLOWLIST_FILE = join(ROOT, "tools", "checks", "rtl-allowlist.json");

const RULES = [
    ["margin-side", /(?:^|[;{\s])margin-(?:left|right)\s*:/],
    ["margin-shorthand", /(?:^|[;{\s])margin\s*:[^;{}]*\b(?:left|right)\b/],
    ["padding-side", /(?:^|[;{\s])padding-(?:left|right)\s*:/],
    ["padding-shorthand", /(?:^|[;{\s])padding\s*:[^;{}]*\b(?:left|right)\b/],
    ["inset-side", /(?:^|[;{\s])(?:left|right)\s*:/],
    ["text-align", /(?:^|[;{\s])text-align\s*:\s*(?:left|right)\b/],
    ["border-side", /(?:^|[;{\s])border-(?:left|right)(?:-(?:width|style|color))?\s*:/],
    ["border-radius-corner", /border-(?:top|bottom)-(?:left|right)-radius\s*:/],
    ["float-clear", /(?:^|[;{\s])(?:float|clear)\s*:\s*(?:left|right)\b/],
    ["background-position", /background-position[^;{}]*\b(?:left|right)\b/],
];

function listCss(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) listCss(full, out);
        else if (entry.name.endsWith(".css")) out.push(full);
    }
    return out;
}

let allow = [];
if (existsSync(ALLOWLIST_FILE)) {
    const data = JSON.parse(readFileSync(ALLOWLIST_FILE, "utf8"));
    allow = Array.isArray(data.allow) ? data.allow : [];
} else {
    console.error(`[rtl] missing ${relative(ROOT, ALLOWLIST_FILE)} — the documented allowlist`);
    process.exit(1);
}

const isAllowed = (file, line) =>
    allow.some((entry) => entry.file === file && entry.line.trim() === line.trim() && entry.reason);

const violations = [];
let allowedHits = 0;
let files = 0;

for (const absolute of listCss(STYLES)) {
    files += 1;
    const file = relative(ROOT, absolute).split("\\").join("/");
    const lines = readFileSync(absolute, "utf8").split(/\r?\n/);
    let inComment = false;
    lines.forEach((rawLine, index) => {
        let line = rawLine;
        if (inComment) {
            const end = line.indexOf("*/");
            if (end === -1) return;
            line = line.slice(end + 2);
            inComment = false;
        }
        const start = line.indexOf("/*");
        if (start !== -1) {
            const end = line.indexOf("*/", start + 2);
            if (end === -1) {
                line = line.slice(0, start);
                inComment = true;
            } else {
                line = line.slice(0, start) + line.slice(end + 2);
            }
        }
        if (!line.trim()) return;
        for (const [rule, pattern] of RULES) {
            if (!pattern.test(line)) continue;
            if (isAllowed(file, line)) {
                allowedHits += 1;
                return;
            }
            violations.push({ file, line: index + 1, rule, text: rawLine.trim() });
        }
    });
}

if (violations.length > 0) {
    console.error(`[rtl] ${violations.length} physical-property violation(s):`);
    for (const violation of violations) {
        console.error(`  error ${violation.file}:${violation.line} [${violation.rule}] ${violation.text}`);
    }
    console.error("[rtl] use logical properties (inset-inline-*, margin-inline-*) or add a justified allowlist entry");
    process.exit(1);
}

console.log(`[rtl] 0 violations in ${files} stylesheet(s); ${allowedHits} allowlisted occurrence(s)`);
for (const entry of allow) console.log(`  allow ${entry.file} — ${entry.reason}`);

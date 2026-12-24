import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const INCLUDE_LINE_RE =
    /^<!--\s*@include\s+partials\/(?:(?:en|chrome)\/)?(?:header|mobile-nav|footer|final-cta)\.html\s*-->$/;
const cache = new Map();

function tryGit(cwd, args) {
    try {
        return execFileSync("git", args, {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            maxBuffer: 32 * 1024 * 1024,
        });
    } catch {
        return "";
    }
}

function normalizedMain(text) {
    const open = text.search(/<main\b/i);
    const close = text.search(/<\/main>/i);
    const slice = open >= 0 && close > open ? text.slice(open, close + 7) : text;
    return slice
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .join("\n");
}

function isLayoutMigration(cwd, sha, rel, addedLines, removedLines) {
    if (!addedLines.includes("<!-- @layout -->") || !removedLines.includes("<!doctype html>")) return false;
    const current = tryGit(cwd, ["show", `${sha}:${rel}`]);
    const parent = tryGit(cwd, ["show", `${sha}^:${rel}`]);
    return Boolean(
        current &&
        parent &&
        /<!--\s*@layout\b/.test(current) &&
        !/<html\b/i.test(current) &&
        /<html\b/i.test(parent) &&
        normalizedMain(current) === normalizedMain(parent),
    );
}

const rootCache = new Map();
export function hasOwnGitHistory(cwd = process.cwd()) {
    const key = resolve(cwd);
    if (rootCache.has(key)) return rootCache.get(key);
    const top = tryGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
    let inside = false;
    if (top) {
        try {
            const norm = (value) => {
                const real = realpathSync(value);
                return process.platform === "win32" ? real.toLowerCase() : real;
            };
            inside = norm(top) === norm(key);
        } catch {
            inside = false;
        }
    }
    rootCache.set(key, inside);
    return inside;
}

export function gitContentDate(rel, { cwd = process.cwd() } = {}) {
    const key = `${cwd}\0${rel}`;
    if (cache.has(key)) return cache.get(key);
    const output = tryGit(cwd, ["log", "-n", "5", "-p", "--unified=0", "--format=%x1e%H%x09%cs", "--", rel]);
    const records = output.split("\x1e").filter(Boolean);
    let result = null;
    for (const record of records) {
        const lines = record.split(/\r?\n/);
        const [sha, date] = (lines.shift() || "").split("\t");
        if (!sha) continue;
        const added = [];
        const removed = [];
        for (const line of lines) {
            if (line.startsWith("+") && !line.startsWith("+++ b/")) added.push(line.slice(1).trim());
            else if (line.startsWith("-") && !line.startsWith("--- a/")) removed.push(line.slice(1).trim());
        }
        const changed = [...added, ...removed].filter(Boolean);
        const includeOnly = changed.length > 0 && changed.every((line) => INCLUDE_LINE_RE.test(line));
        if (includeOnly) continue;
        if (isLayoutMigration(cwd, sha, rel, added.filter(Boolean), removed.filter(Boolean))) continue;
        result = date || null;
        break;
    }
    cache.set(key, result);
    return result;
}

#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync, watch as watchFs } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { SECURITY_HEADERS } from "./reports/security-headers.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const LOCAL_HEADERS = SECURITY_HEADERS.filter(([name]) => name !== "Strict-Transport-Security").map(([name, value]) =>
    name === "Content-Security-Policy"
        ? [
              name,
              value
                  .split(";")
                  .map((directive) => directive.trim())
                  .filter((directive) => directive && directive !== "upgrade-insecure-requests")
                  .join("; "),
          ]
        : [name, value],
);

const MIME = {
    ".avif": "image/avif",
    ".csv": "text/csv; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".mp4": "video/mp4",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".webm": "video/webm",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".xml": "application/xml; charset=utf-8",
};

const args = process.argv.slice(2);
const getArg = (name) => {
    const index = args.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
    if (index === -1) return undefined;
    const hit = args[index];
    if (hit.includes("=")) return hit.slice(hit.indexOf("=") + 1);
    const next = args[index + 1];
    return next !== undefined && !next.startsWith("--") ? next : "";
};

const port = Number(getArg("port") || process.env.PORT || 4173);
const host = getArg("host") || "127.0.0.1";
const watch = args.includes("--watch");
const noHeaders = args.includes("--no-headers");
const rootArg = getArg("root");
const compress = !args.includes("--no-compress");

if (watch && !rootArg) {
    console.log("[serve] --watch: running the initial build…");
    spawnSync(process.execPath, ["tools/build.mjs"], { cwd: ROOT, stdio: "inherit" });
}

const defaultRoot = existsSync(resolve(ROOT, "dist", "index.html")) ? resolve(ROOT, "dist") : ROOT;
const DOC_ROOT = rootArg ? resolve(ROOT, rootArg) : watch ? resolve(ROOT, "dist") : defaultRoot;

function resolveTarget(requestUrl) {
    let pathname;
    try {
        pathname = decodeURIComponent(new URL(requestUrl, `http://${host}:${port}`).pathname);
    } catch {
        return null;
    }
    const relative = normalize(pathname).replace(/^([/\\])+/, "");
    const absolute = resolve(DOC_ROOT, relative);
    if (absolute !== DOC_ROOT && !absolute.startsWith(DOC_ROOT + sep)) return null;

    if (existsSync(absolute)) {
        const stats = statSync(absolute);
        if (stats.isFile()) return absolute;
        if (stats.isDirectory()) {
            const index = join(absolute, "index.html");
            if (existsSync(index)) return index;
        }
    }
    if (extname(relative) === "") {
        const index = join(absolute, "index.html");
        if (existsSync(index)) return index;
    }
    return null;
}

function parseRange(value, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim());
    if (!match || (match[1] === "" && match[2] === "")) return null;
    if (match[1] === "") {
        const length = Number(match[2]);
        if (length === 0) return "unsatisfiable";
        return { start: Math.max(0, size - length), end: size - 1 };
    }
    const start = Number(match[1]);
    const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
    if (start >= size || end < start) return "unsatisfiable";
    return { start, end };
}

const server = createServer((req, res) => {
    if (!noHeaders) for (const [name, value] of LOCAL_HEADERS) res.setHeader(name, value);
    if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("405 Method Not Allowed");
        return;
    }
    const target = resolveTarget(req.url ?? "/");
    if (!target) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 Not Found");
        return;
    }
    const { size } = statSync(target);
    const type = MIME[extname(target).toLowerCase()] ?? "application/octet-stream";
    const headers = {
        "Content-Type": type,
        "Content-Length": size,
        "Cache-Control": "no-store",
    };
    if (!/^text\/html\b/.test(type)) headers["Accept-Ranges"] = "bytes";
    const range = req.headers.range ? parseRange(req.headers.range, size) : null;
    if (range === "unsatisfiable") {
        res.writeHead(416, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Range": `bytes */${size}`,
            "Accept-Ranges": "bytes",
        });
        res.end("416 Range Not Satisfiable");
        return;
    }
    if (range) {
        headers["Content-Length"] = range.end - range.start + 1;
        headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
        res.writeHead(206, headers);
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        createReadStream(target, { start: range.start, end: range.end })
            .on("error", () => res.destroy())
            .pipe(res);
        return;
    }

    const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|xml|manifest\+json)|image\/svg\+xml)/;
    if (compress && COMPRESSIBLE.test(type) && size > 1024) {
        const accept = String(req.headers["accept-encoding"] || "");
        const body = readFileSync(target);
        let payload = null;
        if (/\bbr\b/.test(accept)) {
            payload = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
            headers["Content-Encoding"] = "br";
        } else if (/\bgzip\b/.test(accept)) {
            payload = gzipSync(body);
            headers["Content-Encoding"] = "gzip";
        }
        if (payload) {
            headers["Content-Length"] = payload.length;
            headers.Vary = "Accept-Encoding";
            res.writeHead(200, headers);
            if (req.method === "HEAD") {
                res.end();
                return;
            }
            res.end(payload);
            return;
        }
    }

    res.writeHead(200, headers);
    if (req.method === "HEAD") {
        res.end();
        return;
    }
    createReadStream(target)
        .on("error", () => res.destroy())
        .pipe(res);
});

server.listen(port, host, () => {
    console.log(`[serve] http://${host}:${port}/`);
    console.log(`[serve] document root: ${DOC_ROOT}`);
    console.log(`[serve] compression: ${compress ? "brotli/gzip (--no-compress to disable)" : "off"}`);
    console.log(`[serve] security headers: ${noHeaders ? "off (--no-headers)" : "on"}`);
    if (!watch) {
        console.log("[serve] press Ctrl+C to stop");
        return;
    }
    let timer = null;
    const scheduleRebuild = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            console.log("[serve] change detected — rebuilding…");
            spawnSync(process.execPath, ["tools/build.mjs"], { cwd: ROOT, stdio: "inherit" });
        }, 200);
    };
    for (const dir of ["src", "tools", "public"]) {
        if (existsSync(resolve(ROOT, dir))) watchFs(resolve(ROOT, dir), { recursive: true }, scheduleRebuild);
    }
    if (existsSync(resolve(ROOT, "site.config.json"))) watchFs(resolve(ROOT, "site.config.json"), scheduleRebuild);
    console.log("[serve] watching src/, tools/, public/ and site.config.json (Ctrl+C to stop)");
});

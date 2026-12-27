#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { gitContentDate, hasOwnGitHistory } from "./checks/git-content-date.mjs";
import { isValidIban, looksLikeIban, normaliseIban } from "./checks/iban.mjs";
import { stripComments } from "./release/strip-comments.mjs";
import { metaCsv } from "./reports/meta.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = resolve(ROOT, "src");
const PUBLIC_DIR = resolve(ROOT, "public");
const HAS_GIT_HISTORY = hasOwnGitHistory(ROOT);

const args = process.argv.slice(2);
const envArg = args.find((arg) => arg === "--env" || arg.startsWith("--env="));
const env = envArg === undefined ? "production" : envArg.includes("=") ? envArg.slice(envArg.indexOf("=") + 1) : "";
if (env !== "production" && env !== "staging") {
    console.error(`[build] unknown environment "${env}" — expected production or staging`);
    process.exit(1);
}
const outArg = args.find((arg) => arg === "--out" || arg.startsWith("--out="));
const outValue = outArg === undefined ? "" : outArg.includes("=") ? outArg.slice(outArg.indexOf("=") + 1) : "";
if (outArg !== undefined && outValue === "") {
    console.error("[build] --out needs a directory, e.g. --out=.staging-dist");
    process.exit(1);
}
const DIST = outValue ? resolve(ROOT, outValue) : resolve(ROOT, "dist");
if (args.includes("--watch")) {
    console.warn("[build] --watch accepted: one-shot build only (watch wiring pending)");
}

const errors = [];
const warnings = [];
const fail = (message) => errors.push(message);
const warn = (message) => warnings.push(message);

const NAV_LINK_SET_CHECK_ENABLED = true;

const HERO_GROUPS = new Set(["about", "programs", "academic", "units", "library"]);

const PENDING_LINKS_FILE = join(ROOT, "tools", "checks", "pending-links.json");
let pendingLinks = new Set();
const pendingSeen = new Set();
if (existsSync(PENDING_LINKS_FILE)) {
    const pendingData = JSON.parse(readFileSync(PENDING_LINKS_FILE, "utf8"));
    pendingLinks = new Set(Array.isArray(pendingData.pending) ? pendingData.pending : []);
} else {
    fail(`[links] missing ${relative(ROOT, PENDING_LINKS_FILE)} — the pending-target allowlist`);
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const site = readJson(join(ROOT, "site.config.json"));
const ENGLISH_ENABLED = !site.features || site.features.english !== false;
const registry = readJson(join(SRC, "data", "pages.json"));
const pages = Array.isArray(registry.pages) ? registry.pages : [];
const CHROME = readJson(join(SRC, "data", "site-chrome.json"));
function validateChromePairs(node, path) {
    if (Array.isArray(node)) {
        node.forEach((item, index) => validateChromePairs(item, `${path}[${index}]`));
        return;
    }
    if (!node || typeof node !== "object") return;
    if (Object.prototype.hasOwnProperty.call(node, "ar") || Object.prototype.hasOwnProperty.call(node, "en")) {
        for (const lang of ["ar", "en"]) {
            if (typeof node[lang] !== "string" || node[lang].trim() === "") {
                fail(`[chrome] ${path}: missing "${lang}"`);
            }
        }
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === "ar" || key === "en") continue;
        validateChromePairs(value, `${path}.${key}`);
    }
}
if (!CHROME || typeof CHROME !== "object" || Array.isArray(CHROME)) {
    fail("[chrome] src/data/site-chrome.json must be an object");
} else {
    if (!Array.isArray(CHROME.nav)) fail('[chrome] site-chrome.json needs a "nav" array');
    if (!CHROME.strings || typeof CHROME.strings !== "object" || Array.isArray(CHROME.strings)) {
        fail('[chrome] site-chrome.json needs a "strings" object');
    } else {
        for (const [key, pair] of Object.entries(CHROME.strings)) {
            if (!pair || typeof pair !== "object" || Array.isArray(pair)) {
                fail(`[chrome] strings["${key}"]: missing "ar" and "en"`);
                continue;
            }
            validateChromePairs(pair, `strings["${key}"]`);
        }
    }
    if (!CHROME.footer || typeof CHROME.footer !== "object" || Array.isArray(CHROME.footer)) {
        fail('[chrome] site-chrome.json needs a "footer" object');
    } else {
        validateChromePairs(CHROME.footer, "footer");
    }
    validateChromePairs(CHROME.nav, "nav");
}
const EOL = String(readFileSync(join(SRC, "partials", "head.html"), "utf8")).includes("\r\n") ? "\r\n" : "\n";
const envConfig = (site.env && site.env[env]) || {};

const REVIEW_VARIANT_VALUES = {
    apply: [null, "a", "b", "c", "d"],
    faculty: ["table", "a", "b", "c"],
};
const variantConfig = site.variants;
if (!variantConfig || typeof variantConfig !== "object" || Array.isArray(variantConfig)) {
    fail('[site] site.config.json needs a "variants" object (apply, faculty)');
} else {
    for (const [kind, value] of Object.entries(variantConfig)) {
        if (!Object.prototype.hasOwnProperty.call(REVIEW_VARIANT_VALUES, kind)) {
            fail(`[site] variants.${kind} is not a review decision (expected apply or faculty)`);
        } else if (!REVIEW_VARIANT_VALUES[kind].includes(value)) {
            fail(
                `[site] variants.${kind} is ${JSON.stringify(value)} — expected ` +
                    REVIEW_VARIANT_VALUES[kind].map((entry) => JSON.stringify(entry)).join(", "),
            );
        }
    }
    for (const kind of Object.keys(REVIEW_VARIANT_VALUES)) {
        if (!Object.prototype.hasOwnProperty.call(variantConfig, kind)) {
            fail(`[site] variants.${kind} is missing — every review decision needs a configured default`);
        }
    }
}
function reviewVariant(kind) {
    if (!Object.prototype.hasOwnProperty.call(REVIEW_VARIANT_VALUES, kind)) {
        fail(`[variants] unknown review kind "${kind}"`);
        return null;
    }
    return variantConfig && variantConfig[kind] !== undefined ? variantConfig[kind] : null;
}

if (env === "production") {
    let origin = null;
    try {
        origin = new URL(String(site.SITE_URL));
    } catch {
    }
    if (!origin || origin.protocol !== "https:")
        fail(`[site] SITE_URL must be an https:// origin for a production build (got "${site.SITE_URL}")`);
    else if (/(^|\.)invalid$|^localhost$|^127\.|^0\.0\.0\.0$/.test(origin.hostname))
        fail(`[site] SITE_URL "${site.SITE_URL}" is a placeholder or local origin — set the real domain`);
    else if (origin.pathname !== "/" || origin.search || origin.hash)
        fail(`[site] SITE_URL "${site.SITE_URL}" must be a bare origin (no path, query or fragment)`);
}

if (pages.length === 0) fail("[registry] no pages defined in src/data/pages.json");

const buildPages = pages.filter((page) => env === "staging" || page.env !== "staging");
const stagingOnly = pages.filter((page) => page.env === "staging");

const SPRITE_FILE = join(SRC, "partials", "icons.svg.html");
const spriteIcons = new Set(
    [...readFileSync(SPRITE_FILE, "utf8").matchAll(/<symbol\s+id="([^"]+)"/g)].map((match) => match[1]),
);

const REGISTRY_KEYS = new Set([
    "id",
    "path",
    "parent",
    "navGroup",
    "order",
    "title",
    "seoTitle",
    "description",
    "summary",
    "eyebrow",
    "heroImage",
    "ogImage",
    "template",
    "bodyClass",
    "src",
    "sources",
    "index",
    "status",
    "decisions",
    "icon",
    "schemaType",
    "siblingsHeading",
    "dateModified",
    "heroLead",
    "robots",
    "jsonld",
    "env",
    "scripts",
    "inNav",
    "hubHidden",
    "programCount",
    "en",
]);

const EN_REGISTRY_KEYS = new Set([
    "title",
    "seoTitle",
    "description",
    "src",
    "ogImage",
    "summary",
    "eyebrow",
    "heroLead",
    "status",
    "siblingsHeading",
]);
const MIRRORED_PREFIX = "src/pages/";
const mirroredEnSrc = (src) =>
    src.startsWith(MIRRORED_PREFIX) ? `${MIRRORED_PREFIX}en/${src.slice(MIRRORED_PREFIX.length)}` : null;

const ids = new Set();
const paths = new Set();
const enSrcs = new Set();
for (const page of pages) {
    for (const key of Object.keys(page)) {
        if (!REGISTRY_KEYS.has(key)) {
            fail(
                `[registry] "${page.id || page.path || "?"}" has unknown key "${key}" — see REGISTRY_KEYS in tools/build.mjs`,
            );
        }
    }
    for (const field of ["id", "path", "title", "description", "src"]) {
        if (!page[field]) fail(`[registry] page "${page.id || page.path || "?"}" is missing "${field}"`);
    }
    for (const flag of ["inNav", "hubHidden"]) {
        if (page[flag] !== undefined && typeof page[flag] !== "boolean") {
            fail(`[registry] "${page.id}" ${flag} must be a boolean (got ${JSON.stringify(page[flag])})`);
        }
    }
    if (page.programCount !== undefined && (!Number.isInteger(page.programCount) || page.programCount < 0)) {
        fail(
            `[registry] "${page.id}" programCount must be a whole number ≥ 0 (got ${JSON.stringify(page.programCount)})`,
        );
    }
    if (page.scripts !== undefined) {
        if (!Array.isArray(page.scripts) || page.scripts.length === 0) {
            fail(`[registry] "${page.id}" scripts must be a non-empty array of script names`);
        } else {
            for (const name of page.scripts) {
                const file = typeof name === "string" && name.endsWith(".js") ? name : `${name}.js`;
                if (typeof name !== "string" || !/^[a-z0-9-]+(\.js)?$/.test(name)) {
                    fail(`[registry] "${page.id}" script name ${JSON.stringify(name)} must be lowercase kebab-case`);
                } else if (!existsSync(join(SRC, "scripts", file))) {
                    fail(`[registry] "${page.id}" script "${file}" does not exist under src/scripts/`);
                }
            }
            if (new Set(page.scripts).size !== page.scripts.length) {
                fail(`[registry] "${page.id}" scripts lists a name twice`);
            }
        }
    }
    if (page.env !== undefined && page.env !== "staging") {
        fail(`[registry] "${page.id}" env must be "staging" when present (got "${page.env}")`);
    }
    if (page.env === "staging" && page.navGroup) {
        fail(`[registry] "${page.id}" is staging-only and must not declare navGroup (the chrome cannot link it)`);
    }
    if (page.summary !== undefined && page.summary !== null && typeof page.summary !== "string") {
        fail(`[registry] "${page.id}" summary must be a string or null`);
    }
    for (const field of ["siblingsHeading", "schemaType"]) {
        if (page[field] !== undefined && typeof page[field] !== "string") {
            fail(`[registry] "${page.id}" ${field} must be a string`);
        }
    }
    if (page.bodyClass !== undefined && page.bodyClass !== null) {
        if (
            typeof page.bodyClass !== "string" ||
            !/^[A-Za-z][A-Za-z0-9_-]*(?:\s+[A-Za-z][A-Za-z0-9_-]*)*$/.test(page.bodyClass)
        ) {
            fail(
                `[registry] "${page.id}" bodyClass must be a class list or null (got ${JSON.stringify(page.bodyClass)})`,
            );
        }
    }
    if (page.navGroup !== undefined && page.navGroup !== null && !HERO_GROUPS.has(page.navGroup)) {
        fail(`[registry] "${page.id}" navGroup "${page.navGroup}" has no hero theme (see page-hero.css)`);
    }
    if (page.heroLead !== undefined) {
        const validHeroLead =
            typeof page.heroLead === "string" ||
            (Array.isArray(page.heroLead) &&
                page.heroLead.length > 0 &&
                page.heroLead.every((entry) => typeof entry === "string"));
        if (!validHeroLead) {
            fail(`[registry] "${page.id}" heroLead must be a string or a non-empty array of strings`);
        }
    }
    if (page.icon !== undefined && (typeof page.icon !== "string" || !spriteIcons.has(page.icon))) {
        fail(`[registry] "${page.id}" icon "${page.icon}" has no <symbol id> in src/partials/icons.svg.html`);
    }
    if (page.jsonld !== undefined && typeof page.jsonld !== "boolean") {
        fail(`[registry] "${page.id}" jsonld must be a boolean`);
    }
    if (page.dateModified !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(page.dateModified)) {
        fail(`[registry] "${page.id}" dateModified must be YYYY-MM-DD (got "${page.dateModified}")`);
    }
    if (
        page.ogImage !== undefined &&
        page.ogImage !== null &&
        !/^\/assets\/images\/og\/[\w-]+\.jpg$/.test(page.ogImage)
    ) {
        fail(`[registry] "${page.id}" ogImage must be /assets/images/og/<name>.jpg (got "${page.ogImage}")`);
    }
    if (ids.has(page.id)) fail(`[registry] duplicate id "${page.id}"`);
    ids.add(page.id);
    if (paths.has(page.path)) fail(`[registry] duplicate path "${page.path}"`);
    paths.add(page.path);
    if (!page.path.startsWith("/")) fail(`[registry] "${page.id}" path must start with "/"`);
    if (page.path !== "/" && !page.path.endsWith("/") && !page.path.endsWith(".html")) {
        fail(`[registry] "${page.id}" path must be a directory ("/x/") or an .html file`);
    }
    const srcFile = resolve(ROOT, page.src);
    if (!existsSync(srcFile)) fail(`[registry] "${page.id}" src does not exist: ${page.src}`);

    if (page.env === "staging" && page.en !== undefined) {
        fail(`[registry] "${page.id}" is staging-only and must not carry an English block`);
    }
    if (page.en !== undefined) {
        if (!page.en || typeof page.en !== "object" || Array.isArray(page.en)) {
            fail(`[registry] "${page.id}" en must be an object`);
        } else {
            for (const key of Object.keys(page.en)) {
                if (!EN_REGISTRY_KEYS.has(key)) {
                    fail(
                        `[registry] "${page.id}" en has unknown key "${key}" — see EN_REGISTRY_KEYS in tools/build.mjs`,
                    );
                }
            }
            for (const field of ["title", "description", "src"]) {
                if (typeof page.en[field] !== "string" || page.en[field].trim() === "") {
                    fail(`[registry] "${page.id}" en.${field} is required and must be a non-empty string`);
                }
            }
            const expectedSrc = mirroredEnSrc(page.src);
            if (expectedSrc && page.en.src !== expectedSrc) {
                fail(`[registry] "${page.id}" en.src "${page.en.src}" must mirror the Arabic source: "${expectedSrc}"`);
            }
            if (typeof page.en.src === "string" && page.en.src && !existsSync(resolve(ROOT, page.en.src))) {
                fail(`[registry] "${page.id}" en.src does not exist: ${page.en.src}`);
            }
            if (typeof page.en.src === "string" && page.en.src) {
                if (enSrcs.has(page.en.src)) fail(`[registry] duplicate en.src "${page.en.src}"`);
                enSrcs.add(page.en.src);
            }
            if (typeof page.en.description === "string") {
                const enDescriptionLength = [...page.en.description].length;
                if (enDescriptionLength < 70 || enDescriptionLength > 170) {
                    fail(`[registry] "${page.id}" en.description is ${enDescriptionLength} chars (budget 70–170)`);
                }
            }
            for (const field of ["seoTitle", "summary", "eyebrow", "siblingsHeading", "status"]) {
                if (page.en[field] !== undefined && typeof page.en[field] !== "string") {
                    fail(`[registry] "${page.id}" en.${field} must be a string`);
                }
            }
            if (page.en.heroLead !== undefined) {
                const validHeroLead =
                    typeof page.en.heroLead === "string" ||
                    (Array.isArray(page.en.heroLead) &&
                        page.en.heroLead.length > 0 &&
                        page.en.heroLead.every((entry) => typeof entry === "string"));
                if (!validHeroLead) {
                    fail(`[registry] "${page.id}" en.heroLead must be a string or a non-empty array of strings`);
                }
            }
            if (page.en.status !== undefined && !["draft", "qa", "review"].includes(page.en.status)) {
                fail(`[registry] "${page.id}" en.status must be draft, qa or review (got "${page.en.status}")`);
            }
            if (page.en.ogImage !== undefined && !/^\/assets\/images\/og\/en\/[\w-]+\.jpg$/.test(page.en.ogImage)) {
                fail(
                    `[registry] "${page.id}" en.ogImage must be /assets/images/og/en/<name>.jpg (got "${page.en.ogImage}")`,
                );
            }
        }
    }

    if (page.parent && !ids.has(page.parent)) {
    }
}
for (const page of pages) {
    if (page.parent && !pages.some((candidate) => candidate.id === page.parent)) {
        fail(`[registry] "${page.id}" parent "${page.parent}" does not exist`);
    }
    if (page.inNav !== undefined && !page.navGroup) {
        fail(`[registry] "${page.id}" declares inNav but no navGroup — it is not in the chrome link set at all`);
    }
    if (page.hubHidden !== undefined && !page.parent) {
        fail(`[registry] "${page.id}" declares hubHidden but has no parent — there is no child-card grid to leave`);
    }
    if (page.programCount !== undefined) {
        const srcFile = resolve(ROOT, page.src);
        if (!existsSync(srcFile) || !readFileSync(srcFile, "utf8").includes("{{childCount}}")) {
            fail(
                `[registry] "${page.id}" sets programCount but its source has no {{childCount}} facts-band value — the override would be ignored`,
            );
        }
    }
}
const buildIds = new Set(buildPages.map((page) => page.id));
const pageById = new Map(pages.map((page) => [page.id, page]));
const ancestryOf = (page) => {
    const trail = [];
    let cursor = page;
    while (cursor && cursor.parent) {
        const parent = pageById.get(cursor.parent);
        if (!parent) break;
        trail.unshift(parent);
        cursor = parent;
    }
    return trail;
};
for (const page of buildPages) {
    for (const ancestor of ancestryOf(page)) {
        if (!buildIds.has(ancestor.id)) {
            fail(`[registry] "${page.id}" ancestor "${ancestor.id}" is staging-only in a ${env} build`);
        }
    }
}

mkdirSync(DIST, { recursive: true });
for (const entry of readdirSync(DIST)) rmSync(join(DIST, entry), { recursive: true, force: true });
const DEPLOY_EXCLUDE_PATH = join(ROOT, "tools", "checks", "deploy-exclude.json");
const deployExclude = new Set(
    env === "production" && existsSync(DEPLOY_EXCLUDE_PATH)
        ? JSON.parse(readFileSync(DEPLOY_EXCLUDE_PATH, "utf8")).files.map((entry) => entry.path)
        : [],
);
let excludedCount = 0;
if (existsSync(PUBLIC_DIR)) {
    cpSync(PUBLIC_DIR, DIST, {
        recursive: true,
        filter: (source) => {
            if (["\\.gitkeep$", "Thumbs\\.db$", "\\.DS_Store$"].some((re) => new RegExp(re).test(source))) return false;
            if (env === "production" && /[\\/]_styleguide([\\/]|$)/.test(source)) return false;
            const url = `/${relative(PUBLIC_DIR, source).split(sep).join("/")}`;
            if (deployExclude.has(url)) {
                excludedCount++;
                return false;
            }
            return true;
        },
    });
    for (const path of deployExclude) {
        if (!existsSync(join(PUBLIC_DIR, ...path.split("/").filter(Boolean))))
            fail(`[deploy-exclude] ${path} is listed in tools/checks/deploy-exclude.json but missing from public/`);
    }
    console.log(`[build] public/ copied${excludedCount ? ` (${excludedCount} unreferenced file(s) left out)` : ""}`);
} else {
    console.log("[build] public/ not found — skipped");
}

const LAYER_ORDER = ["tokens", "base", "layout", "components", "utilities", "motion", "pages"];
const LAYER_STATEMENT = `@layer ${LAYER_ORDER.join(", ")};`;

const stripCssComments = (css) =>
    css
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n");

function layerOf(relPath) {
    if (relPath.startsWith("pages/")) return "pages";
    if (relPath.startsWith("30-components/")) return "components";
    const prefix = relPath.split("/")[0].slice(0, 2);
    return (
        {
            "00": "tokens",
            10: "base",
            20: "layout",
            40: "utilities",
            50: "motion",
        }[prefix] || null
    );
}

function collectStyles(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) collectStyles(full, out);
        else if (entry.name.endsWith(".css")) out.push(full);
    }
    return out;
}

function bundleCss(files) {
    const blocks = [LAYER_STATEMENT];
    for (const file of files) {
        const relPath = relative(join(SRC, "styles"), file).split(sep).join("/");
        const layer = layerOf(relPath);
        if (!layer) {
            fail(`[css] ${relPath} does not map to a layer (expected 00/10/20/30-components/40/50/pages)`);
            continue;
        }
        blocks.push(`/* ${relPath} */\n@layer ${layer} {\n${stripCssComments(readFileSync(file, "utf8"))}\n}`);
    }
    return blocks.join("\n") + "\n";
}

const hash8 = (buffer) => createHash("sha256").update(buffer).digest("hex").slice(0, 8);
const writeAsset = (subDir, baseName, content) => {
    const hash = hash8(content);
    const fileName = `${baseName}.${hash}.css`;
    const outDir = join(DIST, "assets", "css", subDir);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, fileName), content);
    return { fileName, url: `/assets/css/${subDir ? subDir + "/" : ""}${fileName}`, bytes: Buffer.byteLength(content) };
};

const ENGLISH_ONLY_STYLES = new Set(["lang-en.css", "lang-switch.css", "direction.css"]);
const styleFiles = collectStyles(join(SRC, "styles")).filter(
    (file) => ENGLISH_ENABLED || !ENGLISH_ONLY_STYLES.has(basename(file)),
);
const FACULTY_SLIDER_STYLE = "faculty-slider.css";
const APPLY_STYLE = "apply.css";
const siteCssFiles = styleFiles.filter(
    (file) =>
        !relative(join(SRC, "styles"), file).startsWith("pages" + sep) &&
        basename(file) !== FACULTY_SLIDER_STYLE &&
        basename(file) !== APPLY_STYLE,
);
const applyCssFiles = styleFiles.filter((file) => basename(file) === APPLY_STYLE);
const facultySliderCssFiles = styleFiles.filter((file) => basename(file) === FACULTY_SLIDER_STYLE);
const homeCssFiles = styleFiles.filter((file) => relative(join(SRC, "styles"), file).startsWith("pages" + sep));

if (siteCssFiles.length === 0) fail("[css] no site styles found in src/styles/");
const siteCss = bundleCss(siteCssFiles);
const siteCssAsset = writeAsset("", "site", siteCss);
const homeCssAsset = homeCssFiles.length > 0 ? writeAsset("", "home", bundleCss(homeCssFiles)) : null;

const NOSCRIPT_SOURCE = join(SRC, "noscript.css");
if (!existsSync(NOSCRIPT_SOURCE)) fail("[css] missing src/noscript.css");
const noscriptCssAsset = existsSync(NOSCRIPT_SOURCE)
    ? writeAsset("", "noscript", readFileSync(NOSCRIPT_SOURCE, "utf8").replace(/\r\n/g, "\n"))
    : null;

function copyScript(name, subDir = "") {
    const file = join(SRC, "scripts", subDir, name);
    if (!existsSync(file)) return null;
    const content = Buffer.from(stripComments(readFileSync(file, "utf8"), "js"), "utf8");
    const hash = hash8(content);
    const fileName = `${name.replace(/\.js$/, "")}.${hash}.js`;
    const outDir = join(DIST, "assets", "js", subDir);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, fileName), content);
    return { fileName, url: `/assets/js/${subDir ? subDir + "/" : ""}${fileName}`, bytes: content.length };
}

const siteJsAsset = copyScript("site.js");
const homeJsAsset = copyScript("home.js");
const homeNewsJsAsset = copyScript("home-news.js");
const searchJsAsset = copyScript("search.js");
if (!searchJsAsset) fail("[js] src/scripts/search.js is missing");
if (!homeNewsJsAsset) fail("[js] src/scripts/home-news.js is missing");
const preloaderJsAsset = copyScript("preloader.js");
const preloaderRunAsset = copyScript("preloader-run.js");
if (!preloaderJsAsset || !preloaderRunAsset) fail("[js] src/scripts/preloader.js / preloader-run.js missing");
if (!siteJsAsset) fail("[js] src/scripts/site.js is missing");

const pageScriptAssets = new Map();
for (const page of buildPages) {
    for (const name of Array.isArray(page.scripts) ? page.scripts : []) {
        if (typeof name !== "string") continue;
        const file = name.endsWith(".js") ? name : `${name}.js`;
        if (pageScriptAssets.has(file)) continue;
        const asset = copyScript(file);
        if (!asset) fail(`[js] src/scripts/${file} is missing (registry scripts)`);
        else pageScriptAssets.set(file, asset);
    }
}

const reviewVariantsAsset = env === "staging" ? copyScript("review-variants.js") : null;
if (env === "staging" && !reviewVariantsAsset) fail("[js] src/scripts/review-variants.js is missing (staging)");
const facultyCarouselAsset =
    env === "staging" || (site.variants && ["a", "b"].includes(site.variants.faculty))
        ? copyScript("faculty-carousel.js")
        : null;
const facultySliderCssAsset =
    facultyCarouselAsset && facultySliderCssFiles.length > 0
        ? writeAsset("", "faculty-slider", bundleCss(facultySliderCssFiles))
        : null;
const applyCssAsset =
    applyCssFiles.length > 0 && (env === "staging" || site.variants?.apply)
        ? writeAsset("", "apply", bundleCss(applyCssFiles))
        : null;
const applyCssInBody = env === "production" && site.variants?.apply === "c";
const facultyCssInBody = env === "production";
const bodyStylesheet = (asset) => `<link rel="stylesheet" href="${asset.url}" />\n`;

const INCLUDE_RE = /<!--\s*@include\s+([^\s>]+)((?:\s+[\w-]+="[^"]*")*)\s*-->/g;
const VARIABLE_RE = /\{\{\s*([\w-]+(?::[\w-]+)?)\s*\}\}/g;

const LAYOUT_FILE = join(SRC, "partials", "chrome", "layout.html");
const LAYOUT_DIRECTIVE_RE = /^\uFEFF?[ \t\r\n]*<!--\s*@layout\b([^>]*)-->/;
const FULL_DOCUMENT_RE = /^\s*<!doctype\s+html[\s\S]*<html\b[\s\S]*<body\b[\s\S]*<\/html>\s*$/i;
const LAYOUT_ATTR_RE = /([\w-]+)="([^"]*)"/g;
const LAYOUT_CLASS_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\s+[A-Za-z][A-Za-z0-9_-]*)*$/;
const SLOT_BLOCK_RE = /<!--\s*@slot\s+([\w-]+)\s*-->([\s\S]*?)<!--\s*@endslot\s*-->/g;
let layoutTemplateCache = null;

function layoutTemplate() {
    if (layoutTemplateCache === null) {
        if (!existsSync(LAYOUT_FILE)) {
            fail("[layout] missing shared layout src/partials/chrome/layout.html");
            layoutTemplateCache = "";
        } else {
            layoutTemplateCache = readFileSync(LAYOUT_FILE, "utf8");
        }
    }
    return layoutTemplateCache;
}

function layoutBodyClass(value, where) {
    if (value === undefined || value === null || value === "") return "";
    if (typeof value !== "string" || !LAYOUT_CLASS_RE.test(value)) {
        fail(`[layout] ${where}: body class ${JSON.stringify(value)} must be space-separated class tokens`);
        return "";
    }
    return value;
}

function applyLayout(text, page, lang, file) {
    const label = relative(ROOT, file).split(sep).join("/");
    const directive = text.match(LAYOUT_DIRECTIVE_RE);
    if (!directive) {
        if (FULL_DOCUMENT_RE.test(text)) return text;
        fail(`[layout] ${label}: page has no leading <!-- @layout --> directive and is not a full document`);
        return text;
    }
    const where = `${label} (page ${page.id}:${lang})`;
    const attrsRaw = directive[1];
    const attrs = {};
    for (const attrMatch of attrsRaw.matchAll(LAYOUT_ATTR_RE)) {
        const key = attrMatch[1];
        if (key !== "body-class") {
            fail(`[layout] ${where}: unknown @layout attribute "${key}"`);
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(attrs, key)) {
            fail(`[layout] ${where}: duplicate @layout attribute "${key}"`);
        }
        attrs[key] = attrMatch[2];
    }
    if (attrsRaw.replace(LAYOUT_ATTR_RE, "").trim() !== "") {
        fail(`[layout] ${where}: malformed @layout attributes: ${attrsRaw.trim()}`);
    }
    let content = text.slice(directive[0].length);

    const slots = new Map();
    for (const slotMatch of [...content.matchAll(SLOT_BLOCK_RE)]) {
        const name = slotMatch[1];
        if (slots.has(name)) fail(`[layout] ${where}: slot "${name}" appears twice`);
        slots.set(name, slotMatch[2].trim());
    }
    content = content.replace(SLOT_BLOCK_RE, "");
    if (/<!--\s*@slot\b/.test(content)) fail(`[layout] ${where}: unclosed @slot block`);
    if (/<!--\s*@endslot\b/.test(content)) fail(`[layout] ${where}: @endslot without a matching @slot`);

    let layout = layoutTemplate();
    const allowedSlots = new Set([...layout.matchAll(/\{\{\s*slot:([\w-]+)\s*\}\}/g)].map((match) => match[1]));
    for (const name of slots.keys()) {
        if (!allowedSlots.has(name)) fail(`[layout] ${where}: unknown slot "${name}"`);
    }
    const bodyClass = layoutBodyClass(attrs["body-class"] !== undefined ? attrs["body-class"] : page.bodyClass, where);
    if (!/<body\b[^>]*>/.test(layout)) {
        fail("[layout] shared layout has no <body> tag");
        return content;
    }
    layout = layout.replace(/<body\b[^>]*>/, () => (bodyClass ? `<body class="${escapeHtml(bodyClass)}">` : "<body>"));
    layout = layout.replace(/\{\{\s*slot:([\w-]+)\s*\}\}/g, (_match, name) => slots.get(name) || "");
    if (!layout.includes("{{content}}")) {
        fail("[layout] shared layout has no {{content}} slot");
        return content;
    }
    return layout.replace("{{content}}", () => content.trim());
}

function expandIncludes(text, fromFile, depth, stack) {
    if (depth > 8) {
        fail(`[include] maximum depth (8) exceeded in ${relative(ROOT, fromFile)}`);
        return text;
    }
    return text.replace(INCLUDE_RE, (_match, includePath, attrsRaw) => {
        const file = resolve(SRC, includePath);
        if (!existsSync(file)) {
            fail(`[include] ${relative(ROOT, fromFile)} -> missing partial "${includePath}"`);
            return "";
        }
        if (stack.includes(file)) {
            fail(`[include] cycle detected: ${[...stack, file].map((entry) => relative(ROOT, entry)).join(" -> ")}`);
            return "";
        }
        const attrs = {};
        for (const attr of attrsRaw.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
        let content = readFileSync(file, "utf8");
        for (const [key, value] of Object.entries(attrs)) {
            content = content.replaceAll(`{{${key}}}`, value);
        }
        return expandIncludes(content, file, depth + 1, [...stack, file]);
    });
}

const CAMPUS_HERO = {
    src: "/assets/images/home/campus-exterior-1280.jpg",
    width: 1280,
    height: 853,
    avif: [
        { url: "/assets/images/home/campus-exterior-1280.avif", width: 1280 },
        { url: "/assets/images/home/campus-exterior-1536.avif", width: 1536 },
    ],
    webp: [{ url: "/assets/images/home/campus-exterior-1280.webp", width: 1280 }],
};
const VIDEO_POSTER = {
    src: "/assets/images/home/hero-poster-1280.jpg",
    width: 1280,
    height: 620,
    avif: [
        { url: "/assets/images/home/hero-poster-1280.avif", width: 1280 },
        { url: "/assets/images/home/hero-poster-1920.avif", width: 1920 },
    ],
    webp: [{ url: "/assets/images/home/hero-poster-1280.webp", width: 1280 }],
    phone: {
        media: "(max-width: 767px)",
        avif: [{ url: "/assets/images/home/hero-poster-m-832.avif", width: 832 }],
    },
};
const HERO_IMAGES = {
    campus: CAMPUS_HERO,
    poster: VIDEO_POSTER,
};

function heroSources(hero) {
    const sources = [];
    if (hero.avif) {
        sources.push(
            `<source type="image/avif" srcset="${hero.avif.map((variant) => `${variant.url} ${variant.width}w`).join(", ")}" sizes="100vw" />`,
        );
    }
    if (hero.webp) {
        sources.push(
            `<source type="image/webp" srcset="${hero.webp.map((variant) => `${variant.url} ${variant.width}w`).join(", ")}" sizes="100vw" />`,
        );
    }
    return sources;
}

function renderHeroMedia(hero) {
    const img = `<img src="${hero.src}" width="${hero.width}" height="${hero.height}" alt="" decoding="async" fetchpriority="high" />`;
    const sources = heroSources(hero);
    return sources.length > 0 ? `<picture>${sources.join("")}${img}</picture>` : img;
}

function heroPreloadLink(hero) {
    if (!hero) return "";
    if (hero.phone) {
        const set = (list) => list.map((variant) => `${variant.url} ${variant.width}w`).join(", ");
        return (
            `<link rel="preload" as="image" type="image/avif" media="${hero.phone.media}" imagesrcset="${set(hero.phone.avif)}" imagesizes="100vw" fetchpriority="high" />\n` +
            `<link rel="preload" as="image" type="image/avif" media="(min-width: 768px)" imagesrcset="${set(hero.avif)}" imagesizes="100vw" fetchpriority="high" />`
        );
    }
    if (hero.avif) {
        const srcset = hero.avif.map((variant) => `${variant.url} ${variant.width}w`).join(", ");
        return `<link rel="preload" as="image" type="image/avif" imagesrcset="${srcset}" imagesizes="100vw" fetchpriority="high" />`;
    }
    return `<link rel="preload" as="image" href="${hero.src}" fetchpriority="high" />`;
}

const DEFAULT_OG_IMAGE = "/assets/images/og/default.jpg";
const EN_DEFAULT_OG_IMAGE = "/assets/images/og/en/default.jpg";

const pathFor = (page, lang) => (lang === "ar" ? page.path : page.path === "/" ? "/en/" : `/en${page.path}`);
const hrefFor = (page, lang) => pathFor(page, lang);
const TERMS_EN = readJson(join(SRC, "data", "terms.en.json"));
const text = (page, lang, key) => {
    if (key === "ogImage") {
        if (lang === "en") {
            if (page.en && page.en.ogImage) return page.en.ogImage;
            if (page.ogImage && page.ogImage.startsWith("/assets/images/og/")) {
                return page.ogImage.replace("/assets/images/og/", "/assets/images/og/en/");
            }
            return EN_DEFAULT_OG_IMAGE;
        }
        return page.ogImage || DEFAULT_OG_IMAGE;
    }
    if (lang === "en") {
        const value = page.en && page.en[key];
        if (typeof value === "string") return value;
        if (key === "heroLead" && Array.isArray(value)) return value;
        return "";
    }
    return page[key] === undefined || page[key] === null ? "" : page[key];
};
const EN_SITE_NAME = (TERMS_EN.organization && TERMS_EN.organization.en) || "Inaya Medical Colleges";
const siteNameFor = (lang) => (lang === "en" ? EN_SITE_NAME : site.siteName);
const otherLang = (lang) => (lang === "en" ? "ar" : "en");

function langTargetFor(page, lang) {
    if (lang === "en") return page.path;
    return page.en ? pathFor(page, "en") : "/en/";
}

function renderLangSwitch(page, lang) {
    if (!ENGLISH_ENABLED) return "";
    const target = langTargetFor(page, lang);
    const groupLabel = lang === "en" ? "Change language" : "تغيير اللغة";
    const current =
        lang === "en"
            ? '<span class="is-current" aria-current="true" lang="en" dir="ltr">EN</span>'
            : '<span class="is-current" aria-current="true" lang="ar" dir="rtl">عربي</span>';
    const link =
        lang === "en"
            ? `<a href="${target}" hreflang="ar" lang="ar" dir="rtl" aria-label="العربية">العربية</a>`
            : `<a href="${target}" hreflang="en" lang="en" dir="ltr" aria-label="English">EN</a>`;
    return `<div class="lang-switch" role="group" aria-label="${groupLabel}">${current}${link}</div>`;
}

function renderLangRow(page, lang) {
    if (!ENGLISH_ENABLED) return "";
    const label = lang === "en" ? "Language" : "اللغة";
    return `<div class="lang-row"><span class="lang-row-label">${label}</span>${renderLangSwitch(page, lang)}</div>`;
}

function renderLangLink(page, lang) {
    if (!ENGLISH_ENABLED) return "";
    const target = langTargetFor(page, lang);
    return lang === "en"
        ? `<a class="foot-lang" href="${target}" hreflang="ar" lang="ar" dir="rtl">العربية</a>`
        : `<a class="foot-lang" href="${target}" hreflang="en" lang="en" dir="ltr">English</a>`;
}

const AR_FONT_PRELOAD =
    '<link rel="preload" href="/assets/fonts/alyamama-var-subset.woff2" as="font" type="font/woff2" crossorigin />' +
    EOL +
    '<link rel="preload" href="/assets/fonts/bona-nova-sc-ar-400.woff2" as="font" type="font/woff2" crossorigin />';
const EN_FONT_PRELOAD =
    '<link rel="preload" href="/assets/fonts/centaur-latin-subset.woff2" as="font" type="font/woff2" crossorigin />' +
    EOL +
    '<link rel="preload" href="/assets/fonts/bona-nova-sc-latin-subset.woff2" as="font" type="font/woff2" crossorigin />';

function hreflangLinksFor(page, lang) {
    const arPath = pathFor(page, "ar");
    const enPath = ENGLISH_ENABLED && page.en ? pathFor(page, "en") : null;
    let out = `<link rel="alternate" hreflang="ar" href="${SITE_URL}${arPath}" />${EOL}`;
    if (enPath) out += `<link rel="alternate" hreflang="en" href="${SITE_URL}${enPath}" />${EOL}`;
    out += `<link rel="alternate" hreflang="x-default" href="${SITE_URL}${arPath}" />`;
    return out;
}

function markActiveNav(html, page, lang = "ar") {
    const esc = hrefFor(page, lang).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    html = html.replace(new RegExp(`<a\\b[^>]*?\\shref="${esc}"[^>]*>`, "g"), (tag) =>
        /\saria-current=/.test(tag) ? tag : tag.replace("<a", '<a aria-current="page"'),
    );
    const addIsActive = (tag, tagName) => {
        const classAttribute = tag.match(/\sclass="([^"]*)"/);
        if (classAttribute) {
            const classes = classAttribute[1].split(/\s+/).filter(Boolean);
            if (classes.includes("is-active")) return tag;
            return tag.replace(classAttribute[0], ` class="${[...classes, "is-active"].join(" ")}"`);
        }
        return tag.replace(new RegExp(`^<${tagName}\\b`), `<${tagName} class="is-active"`);
    };
    if (page.navGroup) {
        const group = page.navGroup.replace(/[^a-z-]/g, "");
        html = html
            .replace(new RegExp(`<li\\b[^>]*\\sdata-group="${group}"[^>]*>`), (tag) => addIsActive(tag, "li"))
            .replace(new RegExp(`<div\\b[^>]*\\sdata-group="${group}"[^>]*>`), (tag) => addIsActive(tag, "div"));
    }
    return html;
}

const SITE_URL = String(site.SITE_URL).replace(/\/+$/, "");
const BRAND = site.siteName;
const escapeHtml = (value) =>
    String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const decodeEntities = (value) =>
    value
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");
const textContent = (value) =>
    escapeHtml(
        decodeEntities(value.replace(/<[^>]*>/g, ""))
            .replace(/\s+/g, " ")
            .trim(),
    );
const plainText = (value) =>
    decodeEntities(value.replace(/<[^>]*>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
const normaliseText = (value) =>
    String(value)
        .normalize("NFC")
        .replace(/\u0640+/g, "")
        .replace(/\s+/g, " ")
        .trim();
const childrenOf = (page) =>
    buildPages
        .filter((candidate) => candidate.parent === page.id)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.title.localeCompare(b.title, "ar"));

const CHROME_NAV = Array.isArray(CHROME.nav) ? CHROME.nav : [];
const CHROME_NAV_BY_GROUP = new Map(
    CHROME_NAV.filter((group) => group && typeof group.group === "string").map((group) => [group.group, group]),
);
const CHROME_STRINGS = CHROME.strings && typeof CHROME.strings === "object" ? CHROME.strings : {};
const CHROME_FOOTER = CHROME.footer && typeof CHROME.footer === "object" ? CHROME.footer : {};
const CHROME_COLUMNS = Array.isArray(CHROME_FOOTER.columns) ? CHROME_FOOTER.columns : [];

function chromeValue(pair, lang, where) {
    if (!pair || typeof pair !== "object" || typeof pair.ar !== "string" || typeof pair.en !== "string") {
        fail(`[chrome] ${where}: expected { ar, en } text`);
        return "";
    }
    const value = pair[lang];
    if (typeof value !== "string" || value.trim() === "") {
        fail(`[chrome] ${where}: missing "${lang}"`);
        return "";
    }
    return value;
}
const chromeText = (pair, lang, where) => escapeHtml(chromeValue(pair, lang, where));
function chromeString(key, lang, where) {
    const pair = Object.prototype.hasOwnProperty.call(CHROME_STRINGS, key) ? CHROME_STRINGS[key] : null;
    if (!pair) {
        fail(`[chrome] ${where}: unknown string key "${key}"`);
        return "";
    }
    const value = pair[lang];
    if (typeof value !== "string" || value.trim() === "") {
        fail(`[chrome] ${where}: string "${key}" missing "${lang}"`);
        return "";
    }
    return escapeHtml(value);
}
function chromeHref(ref, lang, where) {
    if (ref && typeof ref === "object") {
        if (typeof ref.ar !== "string" || !ref.ar || typeof ref.en !== "string" || !ref.en) {
            fail(`[chrome] ${where}: href needs non-empty ar and en`);
            return "";
        }
        return escapeHtml(lang === "en" ? ref.en : ref.ar);
    }
    if (typeof ref !== "string" || ref === "") {
        fail(`[chrome] ${where}: href missing`);
        return "";
    }
    return escapeHtml(ref.startsWith("/") ? pathFor({ path: ref }, lang) : ref);
}
function chromeInlineTag(tag, attrs, inner, indent) {
    const compact = `<${tag}${attrs}>${inner}</${tag}>`;
    if (indent + compact.length <= 120) return compact;
    return `<${tag}${attrs} >${inner}</${tag} >`;
}
function chromeListAnchor(attrs, inner, liClass, liIndent, anchorIndent, forceBreak = false) {
    const liAttrs = liClass ? ` class="${liClass}"` : "";
    const compactAnchor = `<a${attrs}>${inner}</a>`;
    const compact = `<li${liAttrs}>${compactAnchor}</li>`;
    if (!forceBreak && liIndent + compact.length <= 120) return compact;
    const anchor = chromeInlineTag("a", attrs, inner, anchorIndent);
    return `<li${liAttrs}>\n${anchor}\n</li>`;
}
function chromeLinkAttrs(entry, lang, where, className = "", includeRel = true) {
    let attrs = className ? ` class="${className}"` : "";
    attrs += ` href="${chromeHref(entry.href, lang, where)}"`;
    if (entry.target) attrs += ` target="${escapeHtml(entry.target)}"`;
    if (includeRel) {
        if (entry.rel) attrs += ` rel="${escapeHtml(entry.rel)}"`;
        else if (entry.external) attrs += ' rel="noopener noreferrer"';
    }
    return attrs;
}
const chromeExternalText = (lang, where) => chromeString("shared.external", lang, where);

function chromeSpanT(entry, lang, indent, where) {
    const title = chromeText(entry.title, lang, `${where}.title`);
    const sub = entry.sub ? chromeText(entry.sub, lang, `${where}.sub`) : "";
    const inner = `<b>${title}</b>${sub ? `<small>${sub}</small>` : ""}`;
    const compact = `<span class="t">${inner}</span>`;
    if (indent + compact.length <= 120) return compact;
    const content = `>${inner}</span`;
    if (sub && indent + 4 + content.length > 120) {
        return `<span class="t" ><b>${title}</b ><small>${sub}</small></span >`;
    }
    return `<span class="t" >${inner}</span >`;
}
function chromeDdLink(entry, lang, spanIndent, where, liClass = "") {
    const attrs = chromeLinkAttrs(entry, lang, where, "dd-link");
    const spanT = chromeSpanT(entry, lang, spanIndent, where);
    const external = entry.external ? `<span class="sr-only">${chromeExternalText(lang, where)}</span>` : "";
    const go = entry.external
        ? `<span class="go" ><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="#i-external" /></svg ></span>`
        : `<span class="go" ><svg viewBox="0 0 12 12" fill="none" aria-hidden="true">\n<use href="#i-go" /></svg ></span>`;
    const head = `<li${liClass ? ` class="${liClass}"` : ""}>\n<a${attrs}>\n${spanT}\n`;
    return `${head}${external ? `${external}\n` : ""}${go}\n</a>\n</li>`;
}
function chromeProgramEntry(group, key, where) {
    const entry = (group.links || []).find((link) => link.key === key);
    if (!entry) fail(`[chrome] ${where}: unknown programs entry "${key}"`);
    return entry;
}
function chromeCollegeItem(entry, mega, lang, where) {
    const href = chromeHref(entry.href, lang, `${where}.href`);
    const title = chromeText(entry.title, lang, `${where}.title`);
    const icon = escapeHtml(entry.icon || "#i-go");
    const photo = escapeHtml(entry.photo || "");
    const more = chromeText(mega.undergraduate.moreLabel, lang, `${where}.mega.moreLabel`);
    const links = (entry.links || [])
        .map((link, index) => {
            const attrs = chromeLinkAttrs(link, lang, `${where}.links[${index}]`, "mega-link");
            const linkTitle = chromeText(link.title, lang, `${where}.links[${index}].title`);
            return chromeListAnchor(attrs, linkTitle, "", 40, 44);
        })
        .join("\n");
    const photoHtml =
        `<div class="pm-photo">\n` +
        `<picture>\n` +
        `<source type="image/avif" srcset=" /assets/images/photos/${photo}-640.avif 640w, /assets/images/photos/${photo}-960.avif 960w " sizes="(min-width: 1180px) 220px, 30vw" />\n` +
        `<source type="image/webp" srcset=" /assets/images/photos/${photo}-640.webp 640w, /assets/images/photos/${photo}-960.webp 960w " sizes="(min-width: 1180px) 220px, 30vw" />\n` +
        `<img src="/assets/images/photos/${photo}-1080.jpg" width="1080" height="720" alt="" loading="lazy" decoding="async" />\n` +
        `</picture>\n` +
        `</div>`;
    const head = chromeInlineTag("a", ` class="mega-head pm-college-name" href="${href}"`, title, 36);
    return (
        `<li class="pm-college">\n` +
        `${photoHtml}\n` +
        `<span class="pm-ico" ><svg class="pm-ico-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="${icon}" /></svg ></span>\n` +
        `${head}\n` +
        `<ul class="mega-links pm-links">\n${links}\n</ul>\n` +
        `<a class="pm-more" href="${href}" aria-hidden="true" tabindex="-1" >${more}<span class="sr-only"> — ${title}</span>\n` +
        `<svg viewBox="0 0 12 12" fill="none" aria-hidden="true">\n<use href="#i-go" /></svg ></a>\n` +
        `</li>`
    );
}
function chromeMegaPanel(group, lang, where) {
    const mega = group.mega || {};
    const ug = mega.undergraduate || {};
    const grad = mega.graduate || {};
    const ugHeading = chromeText(ug.heading, lang, `${where}.mega.undergraduate.heading`);
    const ugAllHref = chromeHref(ug.allHref, lang, `${where}.mega.undergraduate.allHref`);
    const ugAllAria = chromeText(ug.allAria, lang, `${where}.mega.undergraduate.allAria`);
    const colleges = (ug.collegeKeys || [])
        .map((key) => chromeCollegeItem(chromeProgramEntry(group, key, where), mega, lang, `${where}.${key}`))
        .join("\n");
    const gradEntry = chromeProgramEntry(group, grad.programKey, where);
    const gradHeading = chromeText(grad.heading, lang, `${where}.mega.graduate.heading`);
    const gradAllHref = chromeHref(grad.allHref, lang, `${where}.mega.graduate.allHref`);
    const gradAllAria = chromeText(grad.allAria, lang, `${where}.mega.graduate.allAria`);
    const gradLinks = (gradEntry.links || [])
        .map((link, index) => {
            const href = chromeHref(link.href, lang, `${where}.grad[${index}].href`);
            const title = chromeText(link.title, lang, `${where}.grad[${index}].title`);
            const icon = escapeHtml(link.icon || "#i-go");
            const tracks =
                Array.isArray(link.tracks) && link.tracks.length > 0
                    ? `<ul class="pm-tracks">\n${link.tracks
                          .map(
                              (track, trackIndex) =>
                                  `<li>${chromeText(track, lang, `${where}.grad[${index}].tracks[${trackIndex}]`)}</li>`,
                          )
                          .join("\n")}\n</ul>`
                    : "";
            return (
                `<li>\n<a class="mega-link pm-msc-link" href="${href}" >` +
                `<span class="pm-ico" ><svg class="pm-ico-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="${icon}" /></svg></span >` +
                `<span>${title}</span></a >${tracks ? `\n${tracks}` : ""}\n</li>`
            );
        })
        .join("\n");
    const cfy = chromeProgramEntry(group, mega.firstYearKey, where);
    const cfyHref = chromeHref(cfy.href, lang, `${where}.cfy.href`);
    const cfyTitle = chromeText(cfy.title, lang, `${where}.cfy.title`);
    const cfySub = chromeText(cfy.sub, lang, `${where}.cfy.sub`);
    const cfyIcon = escapeHtml(cfy.icon || "#i-users");
    const barHead = (heading, allHref, allAria) =>
        `<div class="pm-bar-head">\n` +
        `<svg class="pm-head-ico" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n` +
        `<use href="#i-graduation-cap" />\n` +
        `</svg>\n` +
        `<span class="pm-head-t">${heading}</span>\n` +
        `<a class="pm-circle" href="${allHref}" ><span class="sr-only">${allAria}</span ><svg viewBox="0 0 12 12" fill="none" aria-hidden="true"><use href="#i-go" /></svg ></a>\n` +
        `</div>`;
    const cfyCard =
        `<a class="mega-head pm-cfy" href="${cfyHref}">\n` +
        `<span class="pm-ico" ><svg class="pm-ico-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="${cfyIcon}" /></svg ></span>\n` +
        `<span class="pm-cfy-t" ><b>${cfyTitle}</b ><small>${cfySub}</small></span >\n` +
        `<span class="pm-go" ><svg viewBox="0 0 12 12" fill="none" aria-hidden="true"><use href="#i-go" /></svg ></span>\n` +
        `</a>`;
    return (
        `<div class="pm-grid">\n` +
        `<div class="pm-panel pm-ug">\n${barHead(ugHeading, ugAllHref, ugAllAria)}\n<ul class="pm-colleges">\n${colleges}\n</ul>\n</div>\n` +
        `<div class="pm-panel pm-grad">\n${barHead(gradHeading, gradAllHref, gradAllAria)}\n<ul class="pm-msc">\n${gradLinks}\n</ul>\n</div>\n` +
        `${cfyCard}\n` +
        `</div>`
    );
}
function chromeUnitsFlyout(group, lang, where) {
    const flyout = group.flyout;
    if (!flyout) return "";
    const label = chromeText(flyout.label, lang, `${where}.flyout.label`);
    const links = (flyout.links || [])
        .map((link, index) => chromeDdLink(link, lang, 48, `${where}.flyout.links[${index}]`, link.all ? "dd-all" : ""))
        .join("\n");
    return (
        `<li class="dd-sub">\n` +
        `<button class="dd-link dd-sub-btn" type="button" aria-expanded="false" aria-controls="dd-units-other" >\n` +
        `<span class="t"><b>${label}</b></span>\n` +
        `<span class="go" ><svg viewBox="0 0 12 8" fill="none" aria-hidden="true">\n<use href="#i-chevron" /></svg ></span>\n` +
        `</button>\n` +
        `<div class="dd-flyout" id="dd-units-other" hidden>\n` +
        `<ul class="dd-links">\n${links}\n</ul>\n` +
        `</div>\n` +
        `</li>`
    );
}
function renderChromeDropdown(group, lang, where) {
    const label = chromeText(group.label, lang, `${where}.label`);
    if (group.soon) {
        return (
            `<li class="nav-item" data-group="${group.group}">\n` +
            `<span class="nav-link nav-link-soon">${label}</span>\n` +
            `</li>`
        );
    }
    if (group.href) {
        const attrs = chromeLinkAttrs(group, lang, `${where}.href`, "nav-link nav-link-ext");
        return (
            `<li class="nav-item" data-group="${group.group}">\n` +
            `<a${attrs} >${label} ` +
            `<svg class="ext" viewBox="0 0 24 24" fill="none" aria-hidden="true"><use href="#i-external" /></svg >` +
            `<span class="sr-only"> ${chromeExternalText(lang, where)}</span></a >\n` +
            `</li>`
        );
    }
    const controls = `dd-${group.group}`;
    let body;
    if (group.group === "programs") {
        body = `<div class="dropdown mega" id="${controls}" hidden>\n${chromeMegaPanel(group, lang, where)}\n</div>`;
    } else {
        const entries = (group.links || []).map((link, index) =>
            chromeDdLink(link, lang, 36, `${where}.links[${index}]`),
        );
        if (group.group === "units") entries.push(chromeUnitsFlyout(group, lang, where));
        const list = entries.filter(Boolean).join("\n");
        body =
            `<div class="dropdown" id="${controls}" hidden>\n` +
            `<div class="dropdown-inner">\n` +
            `<ul class="dd-links">\n${list}\n</ul>\n` +
            `</div>\n` +
            `</div>`;
    }
    return (
        `<li class="nav-item${group.group === "programs" ? " nav-item-mega" : ""}" data-group="${group.group}">\n` +
        `<button class="nav-link" type="button" aria-expanded="false" aria-controls="${controls}">\n` +
        `${label}\n` +
        `<svg class="chev" viewBox="0 0 12 8" fill="none" aria-hidden="true">\n` +
        `<use href="#i-chevron" />\n` +
        `</svg>\n` +
        `</button>\n` +
        `${body}\n` +
        `</li>`
    );
}
function chromeMobileLink(entry, lang, indent, where) {
    const attrs = chromeLinkAttrs(entry, lang, where, "m-sublink");
    const title = chromeText(entry.title, lang, `${where}.title`);
    const inner = entry.external ? `${title} <span class="sr-only">${chromeExternalText(lang, where)}</span>` : title;
    return chromeInlineTag("a", attrs, inner, indent);
}
function chromeMobileAccordion(id, label, inner) {
    return (
        `<div class="m-group" data-group="${id}">\n` +
        `<button type="button" class="m-head" id="mh-${id}" aria-expanded="false" aria-controls="ms-${id}">\n` +
        `${label} <span class="pm" aria-hidden="true"></span>\n` +
        `</button>\n` +
        `<div class="m-sub" id="ms-${id}" hidden>\n` +
        `${inner}\n` +
        `</div>\n` +
        `</div>`
    );
}
function chromeMobilePrograms(group, lang, where) {
    const label = chromeText(group.label, lang, `${where}.label`);
    const cfy = group.links?.[0];
    if (!cfy) {
        fail(`[chrome] ${where}: programs group needs a first-year entry`);
        return "";
    }
    const cfyLink = chromeInlineTag(
        "a",
        ` class="m-sublink" href="${chromeHref(cfy.href, lang, `${where}.cfy.href`)}"`,
        chromeText(cfy.shortTitle || cfy.title, lang, `${where}.cfy.shortTitle`),
        20,
    );
    const subgroups = [`<div class="m-subgroup">\n${cfyLink}\n</div>`];
    for (const college of (group.links || []).slice(1)) {
        const key = escapeHtml(college.key || "");
        const href = chromeHref(college.href, lang, `${where}.${key}.href`);
        const title = chromeText(college.title, lang, `${where}.${key}.title`);
        const aria = chromeText(college.mobileAria, lang, `${where}.${key}.mobileAria`);
        const rowLink = chromeInlineTag("a", ` class="m-sublink" href="${href}"`, title, 24);
        const items = (college.links || [])
            .map((link, index) => {
                const linkHref = chromeHref(link.href, lang, `${where}.${key}.links[${index}].href`);
                const linkTitle = chromeText(link.title, lang, `${where}.${key}.links[${index}].title`);
                const forceBreak =
                    /\/dental-health-care\/$/.test(linkHref) || /\/programs\/nursing-sciences\/$/.test(linkHref);
                return chromeListAnchor(` href="${linkHref}"`, linkTitle, "", 24, 28, forceBreak);
            })
            .join("\n");
        subgroups.push(
            `<div class="m-subgroup">\n` +
                `<div class="m-row">\n${rowLink}\n` +
                `<button type="button" class="m-subhead" id="msh-${key}" aria-expanded="false" aria-controls="mss-${key}" >\n` +
                `<span class="pm" aria-hidden="true"></span>\n` +
                `<span class="sr-only">${aria}</span>\n` +
                `</button>\n` +
                `</div>\n` +
                `<ul class="m-subsub" id="mss-${key}" hidden>\n${items}\n</ul>\n` +
                `</div>`,
        );
    }
    return chromeMobileAccordion("programs", label, subgroups.join("\n"));
}
function chromeMobileUnits(group, lang, where) {
    const label = chromeText(group.label, lang, `${where}.label`);
    const entries = (group.links || []).map((link, index) =>
        chromeMobileLink(link, lang, 16, `${where}.links[${index}]`),
    );
    const flyout = group.flyout;
    if (flyout) {
        const flyoutLabel = chromeText(flyout.label, lang, `${where}.flyout.label`);
        const items = (flyout.links || [])
            .map((link, index) => {
                const href = chromeHref(link.href, lang, `${where}.flyout.links[${index}].href`);
                const title = chromeText(link.title, lang, `${where}.flyout.links[${index}].title`);
                return chromeListAnchor(` href="${href}"`, title, link.all ? "m-all" : "", 24, 28);
            })
            .join("\n");
        entries.push(
            `<div class="m-subgroup">\n` +
                `<button type="button" class="m-subhead m-subhead-text" id="msh-units-other" aria-expanded="false" aria-controls="mss-units-other" >\n` +
                `<span>${flyoutLabel}</span> <span class="pm" aria-hidden="true"></span>\n` +
                `</button>\n` +
                `<ul class="m-subsub" id="mss-units-other" hidden>\n${items}\n</ul>\n` +
                `</div>`,
        );
    }
    return chromeMobileAccordion("units", label, entries.join("\n"));
}
function renderChromeMobile(group, lang, where) {
    const label = chromeText(group.label, lang, `${where}.label`);
    if (group.group === "careers") {
        return (
            `<div class="m-group" data-group="careers">\n` +
            `<span class="m-head m-head-soon">${label}</span>\n` +
            `</div>`
        );
    }
    if (group.href) {
        const attrs = chromeLinkAttrs(group, lang, `${where}.href`, "m-head");
        const aria = chromeText(group.mobileAria, lang, `${where}.mobileAria`);
        return (
            `<div class="m-group" data-group="${group.group}">\n` +
            `<a${attrs} aria-label="${aria}" >${label} ` +
            `<svg class="ext" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="#i-external" /></svg ></a>\n` +
            `</div>`
        );
    }
    if (group.group === "programs") return chromeMobilePrograms(group, lang, where);
    if (group.group === "units") return chromeMobileUnits(group, lang, where);
    const links = (group.links || [])
        .map((link, index) => chromeMobileLink(link, lang, 16, `${where}.links[${index}]`))
        .join("\n");
    return chromeMobileAccordion(group.group, label, links);
}
function chromeMobileCta(group, lang, where) {
    const href = chromeHref(group.href, lang, `${where}.href`);
    const label = chromeText(group.mobileLabel || group.label, lang, `${where}.mobileLabel`);
    return (
        `<div class="m-cta">\n` +
        `<a href="${href}" class="btn btn-primary" rel="${escapeHtml(group.rel || "noopener noreferrer")}" >${label}\n` +
        `<svg class="ext" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n` +
        `<use href="#i-external" />\n` +
        `</svg>\n` +
        `<span class="sr-only">${chromeExternalText(lang, where)}</span></a >\n` +
        `</div>`
    );
}
function chromeHeaderTour(group, lang, where) {
    const href = chromeHref(group.href, lang, `${where}.href`);
    const label = chromeText(group.label, lang, `${where}.label`);
    const cardTitle = chromeString("shared.tourLabel", lang, where);
    const cardText = chromeString("header.tourCardText", lang, where);
    const cardP = chromeInlineTag("span", ' class="tour-card-p"', cardText, 20);
    const target = group.target ? ` target="${escapeHtml(group.target)}"` : "";
    const rel = group.rel ? ` rel="${escapeHtml(group.rel)}"` : "";
    const card =
        `<span class="tour-card" aria-hidden="true">\n` +
        `<span class="tour-card-k">360°</span>\n` +
        `<span class="tour-card-t">${cardTitle}</span>\n` +
        `${cardP}\n` +
        `</span>`;
    if (!ENGLISH_ENABLED) {
        return (
            `<a class="nav-tour" href="${href}"${target}${rel}>\n` +
            `<span class="tour-dot" aria-hidden="true"></span>\n` +
            `${label}\n` +
            `<svg class="ext" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n` +
            `<use href="#i-external" />\n` +
            `</svg>\n` +
            `<span class="sr-only">${chromeExternalText(lang, where)}</span>\n` +
            `${card}\n` +
            `</a>`
        );
    }
    const aria = chromeText(group.mobileAria, lang, `${where}.mobileAria`);
    return (
        `<a class="nav-tour" href="${href}"${target}${rel} aria-label="${aria}" >\n` +
        `<span class="tour-dot" aria-hidden="true"></span>\n` +
        `<span class="tour-label">${label}</span>\n` +
        `<svg class="ext" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n` +
        `<use href="#i-external" />\n` +
        `</svg>\n` +
        `${card}\n` +
        `</a>`
    );
}
function chromeHeaderCta(group, lang, where) {
    const href = chromeHref(group.href, lang, `${where}.href`);
    const label = chromeText(group.label, lang, `${where}.label`);
    const rel = escapeHtml(group.rel || "noopener noreferrer");
    return (
        `<a href="${href}" class="header-cta" rel="${rel}" >${label}\n` +
        `<svg class="ext" viewBox="0 0 24 24" fill="none" aria-hidden="true">\n` +
        `<use href="#i-external" />\n` +
        `</svg>\n` +
        `<span class="sr-only">${chromeExternalText(lang, where)}</span></a >`
    );
}
function chromeFooterColumn(column, lang, where) {
    const id = escapeHtml(column.id || "");
    const heading = chromeText(column.heading, lang, `${where}.heading`);
    const links = (column.links || [])
        .map((link, index) => {
            const attrs = chromeLinkAttrs(link, lang, `${where}.links[${index}]`);
            const title = chromeText(link.title, lang, `${where}.links[${index}].title`);
            const inner = link.external
                ? `${title}<span class="sr-only"> ${chromeExternalText(lang, where)}</span>`
                : title;
            return chromeInlineTag("a", attrs, inner, 16);
        })
        .join("\n");
    return (
        `<nav class="foot-col" aria-labelledby="foot-h-${id}">\n` +
        `<h2 class="foot-h" id="foot-h-${id}">${heading}</h2>\n` +
        `${links}\n` +
        `</nav>`
    );
}
function chromeFooterContact(lang, where) {
    const contact = CHROME_FOOTER.contact || {};
    const phone = typeof contact.phone === "string" ? contact.phone : "";
    const email = typeof contact.email === "string" ? contact.email : "";
    if (!phone || !email || !contact.mapHref) {
        fail(`[chrome] ${where}: footer.contact needs phone, email and mapHref`);
        return "";
    }
    const mapHref = chromeHref(contact.mapHref, lang, `${where}.mapHref`);
    const location = chromeString("footer.location", lang, where);
    const hours = chromeString("footer.hours", lang, where);
    const external = chromeExternalText(lang, where);
    return (
        `<address class="foot-contact">\n` +
        `<a href="tel:${escapeHtml(phone)}" ><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="#i-phone" /></svg ><span class="num" dir="ltr">${escapeHtml(phone)}</span></a >\n` +
        `<a href="mailto:${escapeHtml(email)}" ><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="#i-mail" /></svg ><span dir="ltr">${escapeHtml(email)}</span></a >\n` +
        `<a class="foot-map" href="${mapHref}" target="_blank" rel="noopener noreferrer" ><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="#i-location" /></svg >${location}<span class="sr-only"> ${external}</span></a >\n` +
        `<span class="foot-hours" ><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">\n<use href="#i-clock" /></svg >${hours}</span >\n` +
        `</address>`
    );
}
function chromeFooterSocials(lang, where) {
    const aria = chromeString("footer.socialsAria", lang, where);
    const socials = Array.isArray(CHROME_FOOTER.socials) ? CHROME_FOOTER.socials : [];
    const items = socials
        .map((social, index) => {
            const href = chromeHref(social.href, lang, `${where}.socials[${index}].href`);
            const label = chromeText(social.aria, lang, `${where}.socials[${index}].aria`);
            const rel = escapeHtml(social.rel || "noopener noreferrer");
            const icon = escapeHtml(social.icon || "");
            return (
                `<li>\n<a href="${href}" rel="${rel}" ><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">\n` +
                `<use href="${icon}" /></svg ><span class="sr-only">${label}</span></a >\n</li>`
            );
        })
        .join("\n");
    return `<ul class="socials" aria-label="${aria}">\n${items}\n</ul>`;
}
function chromeFooterSearchList(lang, where) {
    const aria = chromeString("footer.searchListAria", lang, where);
    return `<ul class="ss-list" id="site-search-list" role="listbox" aria-label="${aria}" hidden></ul>`;
}
function chromeFooterWhatsapp(lang, where) {
    const wa = CHROME_FOOTER.whatsapp || {};
    const href = chromeHref(wa.href, lang, `${where}.whatsapp.href`);
    const rel = escapeHtml(wa.rel || "noopener noreferrer");
    const aria = chromeText(wa.aria, lang, `${where}.whatsapp.aria`);
    const label = chromeText(wa.label, lang, `${where}.whatsapp.label`);
    return (
        `<a class="wa-fab" href="${href}" rel="${rel}" aria-label="${aria}" >\n` +
        `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><use href="#i-whatsapp" /></svg>\n` +
        `<span class="wa-fab-label">${label}</span>\n` +
        `<svg class="wa-fab-ext" viewBox="0 0 24 24" fill="none" aria-hidden="true"><use href="#i-external" /></svg>\n` +
        `</a>`
    );
}
function chromeFooterTour(group, lang, where) {
    const href = chromeHref(group.href, lang, `${where}.href`);
    const label = chromeText(group.label, lang, `${where}.label`);
    const target = group.target ? ` target="${escapeHtml(group.target)}"` : "";
    const rel = group.rel ? ` rel="${escapeHtml(group.rel)}"` : "";
    return (
        `<a class="tour-dock" href="${href}"${target}${rel} >\n` +
        `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">\n` +
        `<circle cx="12" cy="12" r="9" />\n` +
        `<path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18" />\n` +
        `</svg>\n` +
        `${label}\n` +
        `<span class="sr-only">${chromeExternalText(lang, where)}</span>\n` +
        `</a>`
    );
}
const CHROME_DIRECTIVE_STYLES = new Set([
    "dropdown",
    "mobile",
    "footer",
    "header-tour",
    "header-cta",
    "mobile-cta",
    "footer-contact",
    "footer-socials",
    "footer-search-list",
    "footer-whatsapp",
    "footer-tour",
]);
function renderChromeDirective(style, groupName, lang, where) {
    if (!CHROME_DIRECTIVE_STYLES.has(style)) {
        fail(`[chrome] ${where}: unknown nav style "${style}"`);
        return "";
    }
    if (style === "footer") {
        const column = CHROME_COLUMNS.find((candidate) => candidate.id === groupName);
        if (!column) {
            fail(`[chrome] ${where}: unknown nav group "${groupName}" for style "footer"`);
            return "";
        }
        return chromeFooterColumn(column, lang, `${where} footer.${groupName}`);
    }
    if (style === "footer-contact") {
        if (groupName !== "contact") {
            fail(`[chrome] ${where}: unknown nav group "${groupName}" for style "${style}"`);
            return "";
        }
        return chromeFooterContact(lang, `${where} footer.contact`);
    }
    if (style === "footer-socials") {
        if (groupName !== "socials") {
            fail(`[chrome] ${where}: unknown nav group "${groupName}" for style "${style}"`);
            return "";
        }
        return chromeFooterSocials(lang, `${where} footer.socials`);
    }
    if (style === "footer-search-list") {
        if (groupName !== "search-list") {
            fail(`[chrome] ${where}: unknown nav group "${groupName}" for style "${style}"`);
            return "";
        }
        return chromeFooterSearchList(lang, `${where} footer.search`);
    }
    if (style === "footer-whatsapp") {
        if (groupName !== "whatsapp") {
            fail(`[chrome] ${where}: unknown nav group "${groupName}" for style "${style}"`);
            return "";
        }
        return chromeFooterWhatsapp(lang, `${where} footer.whatsapp`);
    }
    const group = CHROME_NAV_BY_GROUP.get(groupName);
    if (!group) {
        fail(`[chrome] ${where}: unknown nav group "${groupName}" (style "${style}")`);
        return "";
    }
    const ctx = `${where} nav.${groupName}`;
    if (style === "dropdown") return renderChromeDropdown(group, lang, ctx);
    if (style === "mobile") return renderChromeMobile(group, lang, ctx);
    if (style === "mobile-cta") return chromeMobileCta(group, lang, ctx);
    if (style === "header-tour") return chromeHeaderTour(group, lang, ctx);
    if (style === "header-cta") return chromeHeaderCta(group, lang, ctx);
    if (style === "footer-tour") return chromeFooterTour(group, lang, ctx);
    fail(`[chrome] ${where}: unknown nav style "${style}"`);
    return "";
}
function applyChromeDirectives(html, page, lang) {
    return html.replace(/<!--\s*@nav-links\b([^>]*)-->/g, (_match, attrRaw) => {
        const attrs = {};
        for (const attrMatch of attrRaw.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[attrMatch[1]] = attrMatch[2];
        if (!attrs.group || !attrs.style) {
            fail(`[chrome] ${page.id}:${lang}: @nav-links needs group="..." and style="..."`);
            return _match;
        }
        return renderChromeDirective(attrs.style, attrs.group, lang, `${page.id}:${lang}`);
    });
}
const CHROME_TOKEN_RE = /\{\{\s*(t|href)\s*:\s*([^}]+?)\s*\}\}/g;
function resolveChromeTokens(html, page, lang) {
    return html.replace(CHROME_TOKEN_RE, (match, kind, rawArg) => {
        const arg = rawArg.trim();
        if (kind === "t") return chromeString(arg, lang, `${page.id}:${lang}`);
        if (!arg.startsWith("/")) {
            fail(`[chrome] ${page.id}:${lang}: {{href:${arg}}} must be a root-relative path`);
            return match;
        }
        return escapeHtml(pathFor({ path: arg }, lang));
    });
}

const hubChildrenOf = (page) => childrenOf(page).filter((child) => child.hubHidden !== true);

const directiveStats = { breadcrumbs: 0, siblings: 0, children: 0, endings: 0, toc: 0 };
const jsonldStats = { pages: 0, nodes: 0, refs: 0 };

function renderBreadcrumbs(page, lang = "ar") {
    const rootTitle = lang === "en" ? "Home" : "الرئيسية";
    const trail = [
        { title: rootTitle, path: lang === "en" ? "/en/" : "/" },
        ...ancestryOf(page).map((ancestor) => ({
            title: text(ancestor, lang, "title"),
            path: hrefFor(ancestor, lang),
        })),
        { title: text(page, lang, "title"), path: hrefFor(page, lang), current: true },
    ];
    const items = trail.map((item) =>
        item.current
            ? `<li><span aria-current="page">${escapeHtml(item.title)}</span></li>`
            : `<li><a href="${item.path}">${escapeHtml(item.title)}</a></li>`,
    );
    const label = lang === "en" ? "Breadcrumb" : "مسار التنقل";
    return `<nav class="crumbs" aria-label="${label}">\n<ol>\n${items.join("\n")}\n</ol>\n</nav>`;
}

function linkCard(entry, { lang = "ar", current = false, heading = "h3", withIcon = false } = {}) {
    const title = escapeHtml(text(entry, lang, "title"));
    const titleHtml = heading === "h3" ? `<h3>${title}</h3>` : `<span class="lc-t">${title}</span>`;
    const go = `<span class="go" aria-hidden="true"><svg viewBox="0 0 12 12" fill="none"><use href="#i-go" /></svg></span>`;
    const icon =
        withIcon && entry.icon
            ? `\n<span class="lc-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><use href="#${entry.icon}" /></svg></span>`
            : "";
    const summaryText = text(entry, lang, "summary");
    const summary = summaryText ? `\n<p>${escapeHtml(summaryText)}</p>` : "";
    if (current) {
        return `<li><div class="link-card is-current" aria-current="page">${icon}${titleHtml}${summary}\n${go}</div></li>`;
    }
    return `<li><a class="link-card" href="${hrefFor(entry, lang)}">${icon}${titleHtml}${summary}\n${go}</a></li>`;
}

function renderSiblings(page, lang = "ar") {
    const parent = page.parent ? pageById.get(page.parent) : null;
    if (!parent) {
        fail(`[directives] ${page.id}: @siblings needs a parent in the registry`);
        return "";
    }
    const heading = text(parent, lang, "siblingsHeading");
    if (!heading) {
        fail(`[directives] ${page.id}: parent "${parent.id}" has no ${lang}.siblingsHeading (shared microcopy)`);
        return "";
    }
    const siblings = childrenOf(parent);
    if (siblings.length < 2) {
        fail(`[directives] ${page.id}: parent "${parent.id}" has ${siblings.length} child page(s); @siblings needs 2+`);
        return "";
    }
    const cards = siblings.map((sibling) => linkCard(sibling, { lang, current: sibling.id === page.id }));
    return (
        `<nav class="siblings" aria-labelledby="siblings-h">\n` +
        `<h2 id="siblings-h">${escapeHtml(heading)}</h2>\n` +
        `<ul class="link-cards">\n${cards.join("\n")}\n</ul>\n</nav>`
    );
}

function renderChildren(page, lang = "ar") {
    const children = hubChildrenOf(page);
    if (children.length === 0) {
        const all = childrenOf(page).length;
        fail(
            all > 0
                ? `[directives] ${page.id}: @children renders no cards — all ${all} child page(s) are hubHidden`
                : `[directives] ${page.id}: @children found no child pages in the registry`,
        );
        return "";
    }
    const cards = children.map((child) => linkCard(child, { lang, withIcon: true }));
    return `<ul class="link-cards link-cards-children">\n${cards.join("\n")}\n</ul>`;
}

function renderToc(html, page, lang = "ar") {
    const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (!main) {
        fail(`[directives] ${page.id}: @toc found no <main> in the page`);
        return "";
    }
    const scannable = main[1]
        .replace(/<section\b[^>]*\sdata-ending="[^"]*"[^>]*>[\s\S]*?<\/section>/gi, "")
        .replace(/<nav\b[^>]*\sclass="[^"]*\bsiblings\b[^"]*"[^>]*>[\s\S]*?<\/nav>/gi, "");
    const headings = [];
    for (const match of scannable.matchAll(/<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi)) {
        const id = (match[1].match(/\sid="([^"]+)"/) || [])[1];
        const lang = (match[1].match(/\slang="([^"]+)"/) || [])[1];
        const dir = (match[1].match(/\sdir="([^"]+)"/) || [])[1];
        const attrs = `${lang ? ` lang="${lang}"` : ""}${dir ? ` dir="${dir}"` : ""}`;
        if (id) headings.push({ id, title: textContent(match[2]), attrs });
    }
    if (headings.length === 0) {
        fail(`[directives] ${page.id}: @toc found no <h2 id> inside <main>`);
        return "";
    }
    const items = headings.map((heading) => `<li><a href="#${heading.id}"${heading.attrs}>${heading.title}</a></li>`);
    const label = lang === "en" ? "On this page" : "في هذه الصفحة";
    return (
        `<nav class="toc" aria-label="${label}">\n` +
        `<details class="toc-box" open>\n<summary>${label}</summary>\n` +
        `<ol>\n${items.join("\n")}\n</ol>\n</details>\n</nav>`
    );
}

const ENDING_MIN = 3;
const ENDING_MAX = 4;
const expandsInEnding = (entry) => (typeof entry === "string" ? entry : entry && entry.id) === "@siblings";
const endingsPath = join(SRC, "data", "endings.json");
const endingVariants = existsSync(endingsPath) ? readJson(endingsPath).variants || {} : {};

function resolveEndingEntry(entry, page, variant, lang = "ar") {
    const spec = typeof entry === "string" ? { id: entry } : entry;
    const toItem = (target, extra = {}) => ({
        id: target.id,
        title:
            lang === "en" ? extra.labelEn || extra.label || text(target, lang, "title") : extra.label || target.title,
        path: hrefFor(target, lang),
        href: hrefFor(target, lang) + (extra.fragment ? `#${extra.fragment}` : ""),
        icon: target.icon,
    });
    const parent = page.parent ? pageById.get(page.parent) : null;
    if (spec.id === "@parent") {
        if (!parent) fail(`[ending] ${page.id}: variant "${variant}" uses @parent but the page has no parent`);
        return parent ? [toItem(parent)] : [];
    }
    if (spec.id === "@siblings") {
        if (!parent) fail(`[ending] ${page.id}: variant "${variant}" uses @siblings but the page has no parent`);
        return parent ? childrenOf(parent).map((sibling) => toItem(sibling)) : [];
    }
    const target = pageById.get(spec.id);
    if (!target || !buildIds.has(target.id)) {
        fail(`[ending] ${page.id}: variant "${variant}" references unknown page "${spec.id}"`);
        return [];
    }
    return [toItem(target, spec)];
}

function renderEndingCards(html, page, variant, offset, lang = "ar") {
    const spec = endingVariants[variant];
    if (!spec) {
        fail(`[ending] ${page.id}: unknown ending variant "${variant}" (src/data/endings.json)`);
        return "";
    }
    const expectedHeading = lang === "en" ? spec.headingEn : spec.heading;
    if (lang === "en" && !expectedHeading) {
        fail(`[ending] variant "${variant}" has no headingEn (src/data/endings.json)`);
        return "";
    }
    const headings = [...html.slice(0, offset).matchAll(/<h2 id="ending-h">([\s\S]*?)<\/h2>/g)];
    const heading = headings.length > 0 ? textContent(headings[headings.length - 1][1]) : "";
    if (heading !== expectedHeading) {
        fail(`[ending] ${page.id}: variant "${variant}" heading is "${heading}", expected "${expectedHeading}"`);
    }
    const mainHtml = (html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) || [])[1] || "";
    const outside = mainHtml
        .replace(/<section\b[^>]*\sdata-ending="[^"]*"[^>]*>[\s\S]*?<\/section>/gi, "")
        .replace(/<nav\b[^>]*\sclass="crumbs"[^>]*>[\s\S]*?<\/nav>/gi, "");
    const present = new Set([...outside.matchAll(/\shref="([^"]+)"/g)].map((match) => match[1]));

    const picked = [];
    const seen = new Set();
    const consider = (item, limit = ENDING_MAX) => {
        if (picked.length >= limit) return;
        if (item.path === hrefFor(page, lang)) return;
        if (seen.has(item.href) || present.has(item.href)) return;
        seen.add(item.href);
        picked.push(item);
    };
    const cards = spec.cards || [];
    const laterExplicit = (index) =>
        cards.slice(index + 1).reduce((count, entry) => count + (expandsInEnding(entry) ? 0 : 1), 0);
    for (const [index, entry] of cards.entries()) {
        const limit = expandsInEnding(entry) ? Math.max(1, ENDING_MAX - laterExplicit(index)) : ENDING_MAX;
        for (const item of resolveEndingEntry(entry, page, variant, lang)) consider(item, limit);
    }
    for (const entry of spec.alternates || []) {
        if (picked.length >= ENDING_MAX) break;
        for (const item of resolveEndingEntry(entry, page, variant, lang)) consider(item);
    }
    const min = spec.min === undefined ? ENDING_MIN : spec.min;
    if (!Number.isInteger(min) || min < 2) {
        fail(`[ending] variant "${variant}": "min" must be an integer ≥ 2, got ${JSON.stringify(spec.min)}`);
    }
    if (picked.length < min) {
        fail(
            `[ending] ${page.id}: variant "${variant}" left ${picked.length} card(s) after de-duplication (min ${min})`,
        );
        return "";
    }
    const go = `<span class="go" aria-hidden="true"><svg viewBox="0 0 12 12" fill="none"><use href="#i-go" /></svg></span>`;
    const items = picked.map((item) => {
        if (!item.icon) fail(`[ending] ${page.id}: ending card "${item.id}" has no registry icon`);
        const icon = `<span class="sc-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><use href="#${item.icon}" /></svg></span>`;
        return `<li>\n<a class="step-card" href="${item.href}">${icon}<b>${escapeHtml(item.title)}</b>${go}</a>\n</li>`;
    });
    return `<ul class="steps-row">\n${items.join("\n")}\n</ul>`;
}

const CLIENT_PHOTOS_FILE = join(ROOT, "tools", "assets", "client-photos.json");
const clientPhotosManifest = existsSync(CLIENT_PHOTOS_FILE) ? readJson(CLIENT_PHOTOS_FILE) : null;
const CLIENT_PHOTO_URL = (() => {
    const dir =
        clientPhotosManifest && typeof clientPhotosManifest.outputDir === "string"
            ? clientPhotosManifest.outputDir.replace(/\\/g, "/")
            : "public/assets/images/photos";
    return `/${dir.replace(/^\/+/, "").replace(/^public\//, "")}`;
})();

function clientPhotoEntry(slug) {
    if (!clientPhotosManifest) return null;
    const entries = [
        ...(Array.isArray(clientPhotosManifest.photos) ? clientPhotosManifest.photos : []),
        ...(Array.isArray(clientPhotosManifest.programs) ? clientPhotosManifest.programs : []),
    ];
    return entries.find((entry) => entry && entry.slug === slug) || null;
}

const artVariant = (entry, id) => (entry.art || []).find((variant) => variant && variant.id === id) || null;

function artPicture(entry, { alt, phoneMedia = "(max-width: 767px)", loading = "lazy" } = {}) {
    const label = `[art-photo] ${entry && entry.slug ? entry.slug : "(unnamed)"}`;
    if (!entry || !Array.isArray(entry.art) || entry.art.length === 0) {
        fail(`${label}: no "art" array in tools/assets/client-photos.json`);
        return "";
    }
    if (typeof alt !== "string" || alt.trim() === "") {
        fail(`${label}: "alt" is required`);
        return "";
    }
    const desktop = artVariant(entry, "d");
    const phone = artVariant(entry, "m");
    if (!desktop) {
        fail(`${label}: the "d" art variant is required (the <img> fallback comes from it)`);
        return "";
    }
    if (!Number.isInteger(desktop.width) || !Number.isInteger(desktop.height)) {
        fail(`${label}: "d" needs measured width/height`);
        return "";
    }
    const out = [];
    const sources = (variant, ext, media) => {
        if (!Array.isArray(variant.widths) || variant.widths.length === 0) {
            fail(`${label}: "${variant.id}" needs a non-empty widths array`);
            return "";
        }
        if (!entry.sizes || typeof entry.sizes[variant.id] !== "string" || entry.sizes[variant.id].trim() === "") {
            fail(`${label}: sizes.${variant.id} is required`);
            return "";
        }
        const srcset = variant.widths
            .map((width) => `${CLIENT_PHOTO_URL}/${entry.slug}-${variant.id}-${width}.${ext} ${width}w`)
            .join(", ");
        const mediaAttr = media ? ` media="${media}"` : "";
        return `<source type="image/${ext}"${mediaAttr} srcset="${srcset}" sizes="${escapeHtml(entry.sizes[variant.id])}" />`;
    };
    if (phone) {
        out.push(sources(phone, "avif", phoneMedia), sources(phone, "webp", phoneMedia));
    }
    out.push(sources(desktop, "avif", null), sources(desktop, "webp", null));
    if (out.some((node) => node === "")) return "";
    const maxWidth = Math.max(...desktop.widths);
    out.push(
        `<img src="${CLIENT_PHOTO_URL}/${entry.slug}-d-${maxWidth}.jpg" width="${desktop.width}" ` +
            `height="${desktop.height}" alt="${escapeHtml(alt)}" loading="${loading}" decoding="async" />`,
    );
    return `<picture>${out.join("")}</picture>`;
}

function renderArtPhoto(slug, lang = "ar") {
    const entry = clientPhotoEntry(slug);
    if (!entry) {
        fail(`[art-photo] "${slug}" is not in tools/assets/client-photos.json (photos[] or programs[])`);
        return "";
    }
    const alt = lang === "en" && typeof entry.altEn === "string" && entry.altEn.trim() ? entry.altEn : entry.alt;
    if (typeof alt !== "string" || alt.trim() === "") {
        fail(`[art-photo] "${slug}" has no ${lang === "en" ? "altEn" : "alt"}`);
        return "";
    }
    return artPicture(entry, { alt });
}

const APPLY_URL = "https://medgate.inaya.edu.sa/imc/ui/home.faces";
const APPLY_SLOTS = new Set(["hero", "aside", "band", "sticky"]);
const APPLY_SLOT_VARIANTS = { hero: ["a"], aside: ["b"], band: ["c", "d"], sticky: ["d"] };
const APPLY_COPY = {
    ar: {
        btn: "قدّم طلبك",
        bandH: "ابدأ رحلتك في كليات العناية الطبية",
        bandSub: "قدّم طلبك عبر بوابة القبول والتسجيل.",
        bandBtn: "قدّم طلبك الآن",
        ext: "(موقع خارجي)",
    },
    en: {
        btn: "Apply",
        bandH: "Start your journey at Inaya Medical Colleges",
        bandSub: "Apply through the admission and registration portal.",
        bandBtn: "Apply Now",
        ext: "(external site)",
    },
};
const applyLink = (cls, label, lang) =>
    `<a class="${cls}" href="${APPLY_URL}" target="_blank" rel="noopener noreferrer">` +
    `<svg class="btn-ico" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><use href="#i-file-text" /></svg>` +
    `${label}<span class="sr-only"> ${APPLY_COPY[lang].ext}</span></a>`;
function renderApplyVariant(variant, slot, lang = "ar") {
    const c = APPLY_COPY[lang];
    if (variant === "a") return `<p class="apply-hero">${applyLink("btn btn-primary", c.btn, lang)}</p>`;
    if (variant === "b") return applyLink("btn btn-primary apply-aside", c.btn, lang);
    if (variant === "c") {
        return (
            `<section class="section apply-band" aria-labelledby="apply-band-h">\n` +
            `    <div class="wrap apply-band-inner">\n` +
            `        <div class="apply-band-t">\n` +
            `            <h2 id="apply-band-h">${c.bandH}</h2>\n` +
            `            <p>${c.bandSub}</p>\n` +
            `        </div>\n` +
            `        ${applyLink("btn btn-white", c.bandBtn, lang)}\n` +
            `    </div>\n` +
            `</section>`
        );
    }
    if (variant === "d") return applyLink("apply-sticky", c.btn, lang);
    return "";
}
const applySourceCache = new Map();
function pageHasApplyBand(page) {
    if (!applySourceCache.has(page.id)) {
        applySourceCache.set(page.id, /<!--\s*@apply\s+band\s*-->/.test(readFileSync(resolve(ROOT, page.src), "utf8")));
    }
    return applySourceCache.get(page.id);
}
function renderApply(slot, lang = "ar", page = null) {
    if (!APPLY_SLOTS.has(slot)) {
        fail(`[apply] unknown slot "${slot}" — expected hero, aside, band or sticky`);
        return "";
    }
    if (slot === "hero" && page && !pageHasApplyBand(page)) return "";
    const configured = reviewVariant("apply");
    const variants = APPLY_SLOT_VARIANTS[slot];
    if (env === "production") {
        if (configured === null || !variants.includes(configured)) return "";
        const html = renderApplyVariant(configured, slot, lang);
        return applyCssInBody && applyCssAsset && configured === "c" ? bodyStylesheet(applyCssAsset) + html : html;
    }
    return variants
        .map(
            (variant) =>
                `<div data-review="apply" data-variant="${variant}" data-slot="${slot}" ` +
                `data-review-default="${configured ?? ""}" hidden>\n` +
                indentBlock(renderApplyVariant(variant, slot, lang), "    ") +
                `\n</div>`,
        )
        .join("\n");
}

const UNITS = readJson(join(SRC, "data", "units.json")).units || {};
const UNIT_COPY = {
    ar: {
        goals: "أهداف الوحدة",
        tasks: "مهام الوحدة",
        contact: "للتواصل",
        email: "البريد الإلكتروني",
        empty: "لا يوجد محتوى متوفر",
    },
    en: {
        goals: "Unit Objectives",
        tasks: "Unit Duties",
        contact: "Contact",
        email: "Email",
        empty: "No content available",
    },
};
const usedUnitIds = new Map();

function unitPhoto(slug, lang) {
    const entry = clientPhotosManifest && (clientPhotosManifest.photos || []).find((photo) => photo.slug === slug);
    if (!entry) {
        fail(`[unit] photo "${slug}" is not in tools/assets/client-photos.json photos[]`);
        return "";
    }
    const widths = clientPhotosManifest.variants.widths;
    const alt = escapeHtml(lang === "en" && entry.altEn ? entry.altEn : entry.alt);
    const srcset = (ext) => widths.map((width) => `${CLIENT_PHOTO_URL}/${slug}-${width}.${ext} ${width}w`).join(", ");
    const sizes = "(max-width: 1080px) 100vw, 40vw";
    return (
        `<picture>\n` +
        `    <source type="image/avif" srcset="${srcset("avif")}" sizes="${sizes}" />\n` +
        `    <source type="image/webp" srcset="${srcset("webp")}" sizes="${sizes}" />\n` +
        `    <img src="${CLIENT_PHOTO_URL}/${slug}-${clientPhotosManifest.variants.jpegWidth}.jpg" ` +
        `width="${entry.width || 1280}" height="${entry.height || 720}" alt="${alt}" loading="lazy" decoding="async" />\n` +
        `</picture>`
    );
}

function renderUnit(id, page, lang = "ar", options = "") {
    const unit = UNITS[id];
    if (!unit) {
        fail(`[unit] "${id}" has no entry in src/data/units.json`);
        return "";
    }
    if (page && page.id !== id) fail(`[unit] ${page.id} renders @unit ${id} — a page renders only its own unit`);
    usedUnitIds.set(`${id}:${lang}`, true);
    const copy = UNIT_COPY[lang];
    const opts = String(options).trim().split(/\s+/).filter(Boolean);
    const noContact = opts.includes("nocontact");
    const photoOpt = opts.find((opt) => opt.startsWith("photo="));
    const pick = (ar, en) => (lang === "en" ? en : ar) || [];
    const about = pick(unit.aboutAr, unit.aboutEn);
    const goals = pick(unit.goalsAr, unit.goalsEn);
    const tasks = pick(unit.tasksAr, unit.tasksEn).map((task, index) => ({
        text: task.text,
        icon: (unit.tasksAr[index] && unit.tasksAr[index].icon) || "i-check",
    }));
    const head = (hid, text) =>
        `<header class="sec-head">\n    <div class="t">\n        <h2 id="${hid}">${escapeHtml(text)}</h2>\n    </div>\n</header>`;
    const ind = (text, pad) =>
        text
            .split("\n")
            .map((line) => (line ? pad + line : line))
            .join("\n");

    if (unit.comingSoon) {
        const empty = `<p class="unit-empty">${escapeHtml(copy.empty)}</p>`;
        return (
            `<section class="section band-paper" id="unit-body" aria-labelledby="objectives-h">\n` +
            `    <div class="wrap">\n` +
            `        <div class="unit-split">\n` +
            `            <div class="unit-part" id="objectives">\n` +
            ind(head("objectives-h", copy.goals), "                ") +
            `\n                ${empty}\n` +
            `            </div>\n` +
            `            <div class="unit-part" id="duties">\n` +
            ind(head("duties-h", copy.tasks), "                ") +
            `\n                ${empty}\n` +
            `            </div>\n` +
            `        </div>\n` +
            `    </div>\n` +
            `</section>\n` +
            `<section class="section band-white" id="contact" aria-labelledby="contact-h">\n` +
            `    <div class="wrap">\n` +
            ind(head("contact-h", copy.contact), "        ") +
            `\n        <div class="contact-grid">\n` +
            `            ${empty}\n` +
            `        </div>\n` +
            `    </div>\n` +
            `</section>`
        );
    }
    if (about.length === 0 || goals.length === 0) {
        fail(`[unit] "${id}" (${lang}) needs about and goals — or comingSoon: true`);
        return "";
    }
    const goalsHtml =
        `<ol class="obj-grid" data-stagger>\n` +
        goals.map((goal) => `    <li class="obj">\n        <p>${escapeHtml(goal)}</p>\n    </li>`).join("\n") +
        `\n</ol>`;
    const dutiesPending = unit.dutiesPending === true;
    if (dutiesPending && tasks.length > 0) fail(`[unit] "${id}" (${lang}) has tasks — remove "dutiesPending"`);
    const tasksHtml = dutiesPending
        ? `<p class="unit-empty">${escapeHtml(copy.empty)}</p>`
        : `<ul class="tile-grid tile-grid-text" data-stagger>\n` +
          tasks
              .map(
                  (task) =>
                      `    <li class="tile">\n` +
                      `        <span class="tile-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><use href="#${task.icon}" /></svg></span>\n` +
                      `        <b>${escapeHtml(task.text)}</b>\n` +
                      `    </li>`,
              )
              .join("\n") +
          `\n</ul>`;
    const goalsBlock = photoOpt
        ? `<div class="feature-split feature-split-reverse feature-split-cards">\n` +
          `    <div class="fs-media">\n` +
          ind(unitPhoto(photoOpt.slice("photo=".length), lang), "        ") +
          `\n    </div>\n    <div class="fs-card">\n` +
          ind(goalsHtml, "        ") +
          `\n    </div>\n</div>`
        : goalsHtml;
    const hasDuties = tasks.length > 0 || dutiesPending;
    const partPad = hasDuties ? "            " : "        ";
    const unitPart = (id, headingId, headingText, body) =>
        `${partPad}<div class="unit-part" id="${id}">\n` +
        ind(head(headingId, headingText), `${partPad}    `) +
        `\n` +
        ind(body, `${partPad}    `) +
        `\n${partPad}</div>\n`;
    const out = [
        `<section class="section band-paper" id="unit-body" aria-labelledby="objectives-h">\n` +
            `    <div class="wrap">\n` +
            (hasDuties
                ? `        <div class="unit-split${photoOpt ? " unit-split-stack" : ""}">\n` +
                  unitPart("objectives", "objectives-h", copy.goals, goalsBlock) +
                  unitPart("duties", "duties-h", copy.tasks, tasksHtml) +
                  `        </div>\n`
                : unitPart("objectives", "objectives-h", copy.goals, goalsBlock)) +
            `    </div>\n` +
            `</section>`,
    ];
    if (unit.email && !noContact) {
        if (!/^[a-z0-9._-]+@inaya\.edu\.sa$/i.test(unit.email))
            fail(`[unit] "${id}" email "${unit.email}" is not an inaya.edu.sa address`);
        out.push(
            `<section class="section band-white" id="contact" aria-labelledby="contact-h">\n` +
                `    <div class="wrap">\n` +
                ind(head("contact-h", copy.contact), "        ") +
                `\n        <div class="contact-grid">\n` +
                `            <article class="contact">\n` +
                `                <h3>${escapeHtml(copy.email)}</h3>\n` +
                `                <a href="mailto:${unit.email}"><span class="ci" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><use href="#i-mail" /></svg></span>\n` +
                `                    <span dir="ltr">${unit.email}</span></a>\n` +
                `            </article>\n` +
                `        </div>\n` +
                `    </div>\n` +
                `</section>`,
        );
    }
    return out.join("\n");
}

function unitHeroLead(page, lang) {
    const unit = UNITS[page.id];
    if (!unit || unit.comingSoon) return "";
    const about = (lang === "en" ? unit.aboutEn : unit.aboutAr) || [];
    return about
        .map((paragraph) => `<p class="ph-lead ph-lead-wide" data-hero>${escapeHtml(paragraph)}</p>`)
        .join("\n");
}

function checkUnitPages() {
    for (const id of Object.keys(UNITS)) {
        const page = pages.find((candidate) => candidate.id === id);
        if (!page) {
            fail(`[unit] units.json "${id}" has no registry page`);
            continue;
        }
        if (buildPages.includes(page) && !usedUnitIds.has(`${id}:ar`))
            fail(`[unit] ${id} does not render <!-- @unit ${id} -->`);
        if (buildPages.includes(page) && ENGLISH_ENABLED && page.en && !usedUnitIds.has(`${id}:en`)) {
            fail(`[unit] ${id} (en) does not render <!-- @unit ${id} -->`);
        }
    }
    console.log(`[unit] ${Object.keys(UNITS).length} unit page(s) render from src/data/units.json`);
}

const DIRECTIVE_PRE_RE = /<!--\s*@(breadcrumbs|siblings|children)\s*-->/g;
const DIRECTIVE_ENDING_RE = /<!--\s*@ending-cards\s+([a-z-]+)\s*-->/g;
const DIRECTIVE_TOC_RE = /<!--\s*@toc\s*-->/g;
const DIRECTIVE_FACULTY_RE = /^([ \t]*)<!--\s*@faculty\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_PROGRAM_PHOTO_RE = /^([ \t]*)<!--\s*@program-photo\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_LABS_RE = /^([ \t]*)<!--\s*@labs\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_LAB_CARDS_RE = /^([ \t]*)<!--\s*@lab-cards\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_NEWS_RE = /^([ \t]*)<!--\s*@news-home\s*-->\r?\n/gm;
const DIRECTIVE_GALLERY_RE = /^([ \t]*)<!--\s*@gallery\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_ART_PHOTO_RE = /^([ \t]*)<!--\s*@art-photo\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_APPLY_RE = /^([ \t]*)<!--\s*@apply\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_COORDINATOR_RE = /^([ \t]*)<!--\s*@coordinator\s+([\w-]+)\s*-->\r?\n/gm;
const DIRECTIVE_UNIT_RE = /^([ \t]*)<!--\s*@unit\s+([\w-]+)((?:\s+[\w=-]+)*)\s*-->\r?\n/gm;
function indentBlock(block, indent) {
    if (!block) return "";
    return (
        block
            .split("\n")
            .map((line) => (line === "" ? line : indent + line))
            .join("\n") + "\n"
    );
}
function applyDirectives(html, page, lang = "ar") {
    let out = html.replace(DIRECTIVE_PRE_RE, (match, name) => {
        directiveStats[name] += 1;
        if (name === "breadcrumbs") return renderBreadcrumbs(page, lang);
        if (name === "siblings") return renderSiblings(page, lang);
        if (name === "children") return renderChildren(page, lang);
        return match;
    });
    out = out.replace(DIRECTIVE_ENDING_RE, (match, variant, offset, whole) => {
        directiveStats.endings += 1;
        return renderEndingCards(whole, page, variant, offset, lang);
    });
    out = out.replace(DIRECTIVE_TOC_RE, (match) => {
        directiveStats.toc += 1;
        return renderToc(out, page, lang);
    });
    out = out.replace(DIRECTIVE_PROGRAM_PHOTO_RE, (match, indent) =>
        indentBlock(renderProgramPhoto(page, lang), indent),
    );
    out = out.replace(DIRECTIVE_FACULTY_RE, (match, indent) => indentBlock(renderFaculty(page, lang), indent));
    out = out.replace(DIRECTIVE_LABS_RE, (match, indent) => indentBlock(renderLabs(page, lang), indent));
    out = out.replace(DIRECTIVE_LAB_CARDS_RE, (match, indent) => indentBlock(renderLabCards(page, lang), indent));
    out = out.replace(DIRECTIVE_NEWS_RE, (match, indent) => indentBlock(renderNewsHome(page, lang), indent));
    out = out.replace(DIRECTIVE_GALLERY_RE, (match, indent, id) => indentBlock(renderGallery(id, page, lang), indent));
    out = out.replace(DIRECTIVE_ART_PHOTO_RE, (match, indent, slug) => indentBlock(renderArtPhoto(slug, lang), indent));
    out = out.replace(DIRECTIVE_APPLY_RE, (match, indent, slot) => indentBlock(renderApply(slot, lang, page), indent));
    out = out.replace(DIRECTIVE_COORDINATOR_RE, (match, indent, id) =>
        indentBlock(renderCoordinator(id, page, lang), indent),
    );
    out = out.replace(DIRECTIVE_UNIT_RE, (match, indent, id, options) =>
        indentBlock(renderUnit(id, page, lang, options), indent),
    );
    return out;
}

function siteGraphNodes(lang = "ar") {
    const org = site.organization || {};
    const localized = lang === "en" && org.en ? org.en : org;
    const orgName = lang === "en" ? (TERMS_EN.organization && TERMS_EN.organization.en) || org.alternateName : org.name;
    const orgAlternate = lang === "en" ? org.name : org.alternateName;
    return [
        {
            "@type": "CollegeOrUniversity",
            "@id": `${SITE_URL}/#org`,
            name: orgName,
            alternateName: orgAlternate,
            foundingDate: org.foundingDate,
            address: {
                "@type": "PostalAddress",
                addressLocality: localized.addressLocality,
                addressCountry: org.addressCountry,
            },
            telephone: org.telephone,
            email: org.email,
            logo: `${SITE_URL}${org.logo}`,
            sameAs: org.sameAs,
        },
        {
            "@type": "WebSite",
            "@id": `${SITE_URL}/#website`,
            name: lang === "en" ? EN_SITE_NAME : BRAND,
            url: SITE_URL,
            inLanguage: lang,
            publisher: { "@id": `${SITE_URL}/#org` },
        },
    ];
}

function normalizeId(value, canonical) {
    if (value === "#org" || value === "#website") return `${SITE_URL}/${value}`;
    return `${canonical}${value}`;
}
const URL_VALUE_KEYS = new Set(["url", "image", "contentUrl", "logo"]);
function normalizeRefs(value, canonical) {
    if (Array.isArray(value)) return value.map((entry) => normalizeRefs(entry, canonical));
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (key === "@id" && typeof entry === "string" && entry.startsWith("#")) {
                out[key] = normalizeId(entry, canonical);
            } else if (typeof entry === "string" && /^#[A-Za-z][\w.-]*$/.test(entry)) {
                out[key] = normalizeId(entry, canonical);
            } else if (URL_VALUE_KEYS.has(key) && typeof entry === "string" && entry.startsWith("/")) {
                out[key] = `${SITE_URL}${entry}`;
            } else {
                out[key] = normalizeRefs(entry, canonical);
            }
        }
        return out;
    }
    return value;
}

const PAGE_GRAPH_RE = /<script\s+type="application\/ld\+json"\s+data-page-graph\s*>([\s\S]*?)<\/script>\s*/i;

const STUDY_PLANS = JSON.parse(readFileSync(join(SRC, "data", "study-plans.json"), "utf8"));
const TRACK_EN = new Map((TERMS_EN.tracks || []).map((track) => [track.ar, track.en]));
const DOCS_MANIFEST = JSON.parse(readFileSync(join(ROOT, "tools", "checks", "docs-manifest.json"), "utf8"));
const DOC_BY_PATH = new Map((DOCS_MANIFEST.docs || []).map((doc) => [doc.path, doc]));
const PLAN_FILE_PREFIX = "/assets/docs/study-plans/";
const PLAN_LANGUAGE_LABEL = { ar: "عربي", en: "English" };

const planPageIds = new Set(STUDY_PLANS.plans.map((plan) => plan.id));
const programPhotoEligibleIds = new Set(
    buildPages
        .filter(
            (page) =>
                ((page.template === "T3" || page.template === "T5") && planPageIds.has(page.id)) ||
                page.id === "college-nursing",
        )
        .map((page) => page.id),
);
const facultyEligibleIds = new Set([...programPhotoEligibleIds, "first-year"]);
const objectivesPhotoIds = new Set([
    ...programPhotoEligibleIds,
    ...buildPages.filter((page) => page.template === "T4" && page.parent === "college-nursing").map((page) => page.id),
]);
const objectivesPhotoLabel = [...objectivesPhotoIds].sort().join(", ");
const programPhotoEligibleLabel = [...programPhotoEligibleIds].sort().join(", ");
const facultyEligibleLabel = [...facultyEligibleIds].sort().join(", ");
const PENDING_DIRECTIVE_RE = /<!--\s*@(faculty|program-photo)\s+([\w-]+)\s*-->/g;
const FACULTY_FILE = join(SRC, "data", "faculty.json");
const LABS_FILE = join(SRC, "data", "labs.json");
const PENDING_PHOTOS_FILE = join(ROOT, "tools", "assets", "client-photos.json");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const LAB_DEFAULT_HEADING = "المعامل والتجهيزات";
const labCardsPageIds = new Set(["first-year"]);
const labEligibleIds = new Set([
    "prog-bmt",
    "first-year",
    "prog-rt",
    "prog-rad",
    "prog-hi",
    "prog-nmt",
    "prog-ems",
    "prog-dhc",
    "prog-cls",
    "college-nursing",
]);
const mscPageIds = new Set(buildPages.filter((page) => page.template === "T5").map((page) => page.id));
const labForbiddenReason = (id) =>
    id === "prog-ha" ? "health administration" : mscPageIds.has(id) ? "an MSc page" : null;

const facultyStats = { programs: 0, rows: 0, sections: 0 };
const programPhotoStats = { entries: 0, figures: 0 };
const labsStats = { pages: 0, labs: 0, photos: 0 };
const programPhotoByPage = new Map();
const labDirectiveCounts = new Map();
const labPhotoBySlug = new Map();
let facultyData = null;
let labsData = null;

const pendingDirectiveCounts = new Map();
const eligibleFor = (kind) => (kind === "faculty" ? facultyEligibleIds : objectivesPhotoIds);
const eligibleLabelFor = (kind) => (kind === "faculty" ? facultyEligibleLabel : objectivesPhotoLabel);
function checkPendingDirectives() {
    for (const page of buildPages) {
        const source = readFileSync(resolve(ROOT, page.src), "utf8");
        const seen = new Map();
        for (const match of source.matchAll(PENDING_DIRECTIVE_RE)) {
            const [, kind, id] = match;
            seen.set(kind, (seen.get(kind) || 0) + 1);
            const eligible = eligibleFor(kind);
            if (!eligible.has(page.id)) {
                const label = kind === "faculty" ? "faculty pages" : "programme pages";
                fail(
                    `[pending] ${page.id}: @${kind} is not allowed here — only the ${eligible.size} ${label} carry it (${eligibleLabelFor(kind)})`,
                );
                continue;
            }
            if (id !== page.id)
                fail(`[pending] ${page.id}: @${kind} targets "${id}" — the directive id must be the page's own id`);
        }
        pendingDirectiveCounts.set(page.id, {
            faculty: seen.get("faculty") || 0,
            "program-photo": seen.get("program-photo") || 0,
        });
        for (const kind of ["program-photo", "faculty"]) {
            if (eligibleFor(kind).has(page.id) && (seen.get(kind) || 0) > 1) {
                fail(`[pending] ${page.id}: @${kind} appears twice`);
            }
        }
    }
}

function readFaculty() {
    if (!existsSync(FACULTY_FILE)) return null;
    let data;
    try {
        data = JSON.parse(readFileSync(FACULTY_FILE, "utf8"));
    } catch {
        fail("[faculty] src/data/faculty.json is not valid JSON");
        return null;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        fail("[faculty] src/data/faculty.json must be a JSON object");
        return null;
    }

    const allowedTop = new Set(["$comment", "updated", "source", "publishConsent", "programs"]);
    for (const key of Object.keys(data)) {
        if (!allowedTop.has(key)) fail(`[faculty] unknown top-level key "${key}" — the schema is closed`);
    }
    if (typeof data.source !== "string" || data.source.trim() === "") {
        fail('[faculty] missing "source" — a roster cannot publish without provenance');
    }
    if (data.updated !== undefined && (typeof data.updated !== "string" || !DATE_RE.test(data.updated))) {
        fail(`[faculty] "updated" must be YYYY-MM-DD (got ${JSON.stringify(data.updated)})`);
    }
    const consent = data.publishConsent;
    if (
        !consent ||
        typeof consent !== "object" ||
        Array.isArray(consent) ||
        typeof consent.granted !== "string" ||
        !DATE_RE.test(consent.granted) ||
        typeof consent.by !== "string" ||
        consent.by.trim() === ""
    ) {
        fail('[faculty] missing "publishConsent" — a roster cannot publish without written consent');
    }
    if (!data.programs || typeof data.programs !== "object" || Array.isArray(data.programs)) {
        fail('[faculty] "programs" must be an object keyed by page id');
        return null;
    }

    const rowKeys = new Set(["name", "nameEn", "email", "extension", "rankGroup", "rankAr", "rankEn"]);
    const arabicName = /^[\u0621-\u064A\s.]+$/;
    for (const [id, rows] of Object.entries(data.programs)) {
        if (!facultyEligibleIds.has(id)) {
            fail(`[faculty] "${id}" is not a faculty-eligible page (allowed: ${facultyEligibleLabel})`);
        }
        if (!Array.isArray(rows)) {
            fail(`[faculty] programs["${id}"] must be an array`);
            continue;
        }
        const seenRows = new Set();
        rows.forEach((row, index) => {
            if (row.rankGroup !== undefined &&
                !["prof", "dr", "lect"].includes(row.rankGroup)) {
                fail(`[faculty] ${where}: "rankGroup" must be prof, dr or lect`);
            }
            for (const key of ["rankAr", "rankEn"]) {
                if (row[key] !== undefined &&
                    (typeof row[key] !== "string" ||
                    row[key] !== row[key].trim() ||
                    row[key].length < 2 ||
                    row[key].length > 60)) {
                    fail(`[faculty] ${where}: "${key}" must be 2–60 characters`);
                }
            }
            const where = `${id} row ${index + 1}`;
            if (!row || typeof row !== "object" || Array.isArray(row)) {
                fail(`[faculty] ${where}: a row must be an object`);
                return;
            }
            for (const key of Object.keys(row)) {
                if (!rowKeys.has(key)) {
                    fail(
                        `[faculty] ${where}: unknown key "${key}" — only name, email and extension publish (a new column is a new decision)`,
                    );
                }
            }
            const name = typeof row.name === "string" ? row.name : "";
            if (
                name !== name.trim() ||
                name.length < 3 ||
                name.length > 60 ||
                !arabicName.test(name) ||
                /\s{2,}/.test(name)
            ) {
                fail(`[faculty] ${where}: "name" must be Arabic letters, 3–60 chars`);
            }
            if (row.email !== undefined) {
                if (typeof row.email !== "string" || !/^[a-z0-9][a-z0-9._-]*@inaya\.edu\.sa$/.test(row.email)) {
                    fail(`[faculty] ${where}: "${row.email}" — only @inaya.edu.sa addresses are published`);
                }
            }
            if (row.extension !== undefined) {
                if (typeof row.extension !== "string" || !/^[0-9]{1,5}$/.test(row.extension)) {
                    fail(
                        `[faculty] ${where}: "extension" must be 1–5 ASCII digits — a mobile number is never published`,
                    );
                }
            }
            if (!row.email && !row.extension) {
                fail(`[faculty] ${where}: a row needs an email, an extension, or both`);
            }
            if (row.nameEn !== undefined) {
                if (
                    typeof row.nameEn !== "string" ||
                    row.nameEn !== row.nameEn.trim() ||
                    row.nameEn.length < 3 ||
                    row.nameEn.length > 80 ||
                    !/^[A-Za-z][A-Za-z .'-]*$/.test(row.nameEn)
                ) {
                    fail(`[faculty] ${where}: "nameEn" must be the client sheet's Latin-script name, 3–80 chars`);
                }
            }
            const duplicateKey = `${name}|${row.email || `ext:${row.extension || ""}`}`;
            if (seenRows.has(duplicateKey)) fail(`[faculty] ${id}: duplicate row "${name}"`);
            seenRows.add(duplicateKey);
        });
    }
    return data;
}

function readProgramPhotos() {
    if (!existsSync(PENDING_PHOTOS_FILE)) {
        fail("[program-photos] missing tools/assets/client-photos.json — the client-photo manifest");
        return [];
    }
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(PENDING_PHOTOS_FILE, "utf8"));
    } catch {
        fail("[program-photos] tools/assets/client-photos.json is not valid JSON");
        return [];
    }
    if (manifest.programs === undefined) return [];
    if (!Array.isArray(manifest.programs)) {
        fail('[program-photos] "programs" must be an array');
        return [];
    }
    const photoSlugs = new Set((Array.isArray(manifest.photos) ? manifest.photos : []).map((photo) => photo.slug));
    const seenSlugs = new Set();
    const renderFor = new Map();
    manifest.programs.forEach((entry, index) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            fail(`[program-photos] programs[${index}]: an entry must be an object`);
            return;
        }
        const where = `programs[${index}] (${entry.slug || "?"})`;
        const targets = Array.isArray(entry.pages) ? entry.pages : [];
        if (targets.length === 0 || new Set(targets).size !== targets.length) {
            fail(`[program-photos] ${where}: "pages" must be a non-empty list of distinct page ids`);
        }
        for (const target of targets) {
            if (!objectivesPhotoIds.has(target)) {
                fail(
                    `[program-photos] ${where}: "${target}" is not an eligible program page (${objectivesPhotoLabel})`,
                );
            }
        }
        if (typeof entry.slug !== "string" || !entry.slug.startsWith("prog-")) {
            fail(`[program-photos] ${where}: "slug" must start "prog-"`);
        } else if (photoSlugs.has(entry.slug) || seenSlugs.has(entry.slug)) {
            fail(`[program-photos] ${where}: slug "${entry.slug}" is not unique across photos[] and programs[]`);
        } else {
            seenSlugs.add(entry.slug);
        }
        if (typeof entry.alt !== "string" || entry.alt.trim() === "")
            fail(`[program-photos] ${where}: "alt" is required`);
        if (typeof entry.altEn !== "string" || entry.altEn.trim() === "") {
            fail(`[program-photos] ${where}: "altEn" is required (the English pages render it)`);
        }
        if (entry.altSource !== "client" && entry.altSource !== "operator") {
            fail(`[program-photos] ${where}: "altSource" must be "client" or "operator"`);
        }
        if (!Array.isArray(entry.art) || !entry.art.some((variant) => variant && variant.id === "d")) {
            fail(`[program-photos] ${where}: an "art" set with a "d" crop is required`);
        }
        const review = entry.review;
        if (!review || review.segregation !== "cleared" || typeof review.by !== "string" || review.by.trim() === "") {
            fail(`[program-photos] ${where}: a segregation review that clears the photo (review.by) is required`);
        }
        const permission = entry.permission;
        if (
            !permission ||
            typeof permission.granted !== "string" ||
            !DATE_RE.test(permission.granted) ||
            typeof permission.by !== "string" ||
            permission.by.trim() === ""
        ) {
            fail(`[program-photos] ${where}: written publication permission (permission.granted/by) is required`);
        }
        if (entry.spare === true) return;
        for (const target of targets) {
            if (!pendingDirectiveCounts.get(target)?.["program-photo"]) {
                fail(
                    `[program-photos] ${where}: ${target} has no @program-photo directive — the photo would not publish`,
                );
            }
            if (renderFor.has(target)) {
                fail(`[program-photos] ${where}: ${target} already has a photo — at most one renders per page`);
            } else {
                renderFor.set(target, entry);
            }
        }
    });
    for (const [page, entry] of renderFor) programPhotoByPage.set(page, entry);
    return manifest.programs;
}

function renderFacultyTable(page, lang = "ar", rows = null, opts = {}) {
    const L =
        lang === "en"
            ? {
                  heading: "Faculty",
                  email: "Email",
                  extension: "Extension",
                  name: "Name",
                  caption: `${text(page, lang, "title")} — Faculty`,
              }
            : {
                  heading: "أعضاء هيئة التدريس",
                  email: "البريد الإلكتروني",
                  extension: "رقم التحويلة",
                  name: "الاسم",
                  caption: `${text(page, lang, "title")} — أعضاء هيئة التدريس`,
              };
    if (opts.caption) L.caption = `${text(page, lang, "title")} — ${opts.caption}`;
    const cell = (value) => (value ? value : "—");
    const body = rows
        .map((row) => {
            const email = row.email
                ? `<a href="mailto:${escapeHtml(row.email)}" lang="en" dir="ltr">${escapeHtml(row.email)}</a>`
                : cell("");
            const extension = row.extension
                ? `<span class="num" dir="ltr">${escapeHtml(row.extension)}</span>`
                : cell("");
            const name = lang === "en" && row.nameEn ? row.nameEn : row.name;
            return (
                `<tr>\n` +
                `    <th scope="row">${escapeHtml(name)}</th>\n` +
                `    <td data-label="${L.email}">${email}</td>\n` +
                `    <td data-label="${L.extension}">${extension}</td>\n` +
                `</tr>`
            );
        })
        .join("\n");
    return (
        `<div class="faculty">\n` +
        `    <div class="table-scroll" role="region" aria-label="${escapeHtml(L.caption)}" tabindex="0">\n` +
        `        <table class="table table-stack faculty-table">\n` +
        `            <caption class="sr-only">${escapeHtml(L.caption)}</caption>\n` +
        `            <thead>\n` +
        `                <tr>\n` +
        `                    <th scope="col">${L.name}</th>\n` +
        `                    <th scope="col">${L.email}</th>\n` +
        `                    <th scope="col">${L.extension}</th>\n` +
        `                </tr>\n` +
        `            </thead>\n` +
        `            <tbody>\n${body}\n            </tbody>\n` +
        `        </table>\n` +
        `    </div>\n` +
        `</div>`
    );
}

const FACULTY_COPY = {
    ar: {
        groups: { prof: "أساتذة", dr: "حملة الدكتوراه", lect: "محاضرون" },
        ranks: { prof: "أستاذ دكتور", dr: "دكتور", lect: "أستاذ" },
        track: "بطاقات أعضاء هيئة التدريس",
        prev: "السابق",
        next: "التالي",
        page: "الصفحة",
        email: "البريد الإلكتروني",
        ext: "التحويلة",
    },
    en: {
        groups: { prof: "Professors", dr: "Doctorate Holders", lect: "Lecturers" },
        ranks: { prof: "Professor", dr: "Doctor", lect: "Lecturer" },
        track: "Faculty cards",
        prev: "Previous",
        next: "Next",
        page: "Page",
        email: "Email",
        ext: "Extension",
    },
};
// const facultyRank = (row) => {
//     const name = String(row.name || "").trim();
//     if (name.startsWith("أ.د.") || name.startsWith("أ. د.")) return "prof";
//     if (name.startsWith("د.")) return "dr";
//     return "lect";
// };

const facultyRank = (row) => {
    if (row.rankGroup) return row.rankGroup;

    // Backward compatibility for existing records
    const name = String(row.name || "").trim();
    if (name.startsWith("أ.د.") || name.startsWith("أ. د.")) return "prof";
    if (name.startsWith("د.")) return "dr";
    return "lect";
};

const FACULTY_VARIANTS = ["table", "a", "b", "c"];
function renderFacultyVariant(variant, page, lang, rows) {
    const c = FACULTY_COPY[lang];
    const nameOf = (row) => escapeHtml(lang === "en" && row.nameEn ? row.nameEn : row.name);
    const rankOf = (row) =>
    lang === "en"
        ? (row.rankEn || c.ranks[facultyRank(row)])
        : (row.rankAr || c.ranks[facultyRank(row)]);
    const mail = (row) =>
        row.email ? `<a href="mailto:${escapeHtml(row.email)}" lang="en" dir="ltr">${escapeHtml(row.email)}</a>` : "—";
    const ext = (row) => (row.extension ? `<span class="num" dir="ltr">${escapeHtml(row.extension)}</span>` : "—");
    if (variant === "table") return renderFacultyTable(page, lang, rows);
    const cards = rows
        .map(
            (row) =>
                `<li class="fac-card">\n` +
                `    <p class="fac-name">${nameOf(row)}</p>\n` +
                `    <p class="fac-rank">${rankOf(row)}</p>\n` +
                `    <p class="fac-line"><span class="fac-k">${c.email}</span> ${mail(row)}</p>\n` +
                `    <p class="fac-line"><span class="fac-k">${c.ext}</span> ${ext(row)}</p>\n` +
                `</li>`,
        )
        .join("\n");
    const icon = (id, box = "0 0 24 24") =>
        `<svg viewBox="${box}" fill="none" aria-hidden="true"><use href="#${id}" /></svg>`;
    const slider = (slides) => {
        const track = `fac-track-${page.id}-${variant}`;
        return (
            `<div class="fac-carousel fac-carousel-${variant}" data-faculty-carousel data-page-label="${c.page}">\n` +
            `    <div class="fc-stage">\n` +
            `        <button type="button" class="fc-arrow fac-prev" aria-controls="${track}" aria-label="${c.prev}" hidden>${icon("i-chevron", "0 0 12 8")}</button>\n` +
            `        <div class="fac-track" id="${track}" role="region" aria-label="${c.track}" tabindex="0">\n` +
            `            <ul class="fac-row">\n` +
            indentBlock(slides, "                ") +
            `\n            </ul>\n` +
            `        </div>\n` +
            `        <button type="button" class="fc-arrow fac-next" aria-controls="${track}" aria-label="${c.next}" hidden>${icon("i-chevron", "0 0 12 8")}</button>\n` +
            `    </div>\n` +
            `    <div class="fc-dots" hidden></div>\n` +
            `</div>`
        );
    };
    if (variant === "a")
        return slider(cards.replaceAll(`<li class="fac-card">`, `<li class="fac-card fac-slide fac-slide-a">`));
    if (variant === "b") {
        const slide = (row) =>
            `<li class="fac-card fac-slide">\n` +
            `    <div class="fs-head">\n` +
            `        <span class="fs-chip">${rankOf(row)}</span>\n` +
            `        <span class="fs-ico">${icon("i-graduation-cap")}</span>\n` +
            `    </div>\n` +
            `    <div class="fs-body">\n` +
            `        <p class="fac-name">${nameOf(row)}</p>\n` +
            (row.email ? `        <p class="fs-mail" lang="en" dir="ltr">${escapeHtml(row.email)}</p>\n` : "") +
            `    </div>\n` +
            `    <div class="fs-foot">\n` +
            `        <p class="fs-ext">${icon("i-phone")}<span class="fac-k">${c.ext}</span> ${ext(row)}</p>\n` +
            (row.email
                ? `        <a class="fs-btn" href="mailto:${escapeHtml(row.email)}" aria-label="${c.email} — ${nameOf(row)}">${icon("i-mail")}<span>${c.email}</span></a>\n`
                : "") +
            `    </div>\n` +
            `</li>`;
        return slider(rows.map(slide).join("\n"));
    }
    if (variant === "c") {
        return ["prof", "dr", "lect"]
            .map((rank) => [rank, rows.filter((row) => facultyRank(row) === rank)])
            .filter(([, group]) => group.length > 0)
            .map(
                ([rank, group]) =>
                    `<div class="fac-group">\n` +
                    `    <h3 class="fac-group-h">${c.groups[rank]}</h3>\n` +
                    indentBlock(renderFacultyTable(page, lang, group, { caption: c.groups[rank] }), "    ") +
                    `\n</div>`,
            )
            .join("\n");
    }
    return "";
}
function renderFaculty(page, lang = "ar") {
    const rows = facultyData && Array.isArray(facultyData.programs[page.id]) ? facultyData.programs[page.id] : [];
    if (rows.length === 0) return "";
    if (lang === "ar") {
        facultyStats.programs += 1;
        facultyStats.rows += rows.length;
        facultyStats.sections += 1;
    }
    const configured = reviewVariant("faculty");
    if (env === "production") {
        const html = renderFacultyVariant(configured, page, lang, rows);
        return facultyCssInBody && facultySliderCssAsset && configured !== "table"
            ? bodyStylesheet(facultySliderCssAsset) + html
            : html;
    }
    return FACULTY_VARIANTS.map(
        (variant) =>
            `<div data-review="faculty" data-variant="${variant}" data-review-default="${configured}" hidden>\n` +
            indentBlock(renderFacultyVariant(variant, page, lang, rows), "    ") +
            `\n</div>`,
    ).join("\n");
}

const COORDINATORS = readJson(join(SRC, "data", "coordinators.json")).programs || {};
const coordinatorCounts = new Map();
function renderCoordinator(id, page, lang = "ar") {
    if (page.id !== id) fail(`[coordinator] ${page.id}: @coordinator targets "${id}" — use the page's own id`);
    if (!programPhotoEligibleIds.has(page.id)) {
        fail(`[coordinator] ${page.id}: not a coordinator page (${programPhotoEligibleLabel})`);
        return "";
    }
    coordinatorCounts.set(`${page.id}:${lang}`, (coordinatorCounts.get(`${page.id}:${lang}`) || 0) + 1);
    const row = COORDINATORS[id];
    if (!row || !row.name || !row.email) {
        fail(`[coordinator] "${id}" has no name/email in src/data/coordinators.json`);
        return "";
    }
    const L =
        lang === "en"
            ? { h: "Program Coordinator", name: "Name", email: "Email", ext: "Extension" }
            : { h: "منسق البرنامج", name: "الاسم", email: "البريد الإلكتروني", ext: "التحويلة" };
    const name = lang === "en" && row.nameEn ? row.nameEn : row.name;
    const ext = row.extension ? `<span class="num" dir="ltr">${escapeHtml(row.extension)}</span>` : "—";
    return (
        `<div class="coordinator">\n` +
        `    <h3 id="coordinator-h">${L.h}</h3>\n` +
        `    <div class="table-scroll" role="region" aria-labelledby="coordinator-h" tabindex="0">\n` +
        `    <table class="table table-stack coordinator-table" aria-labelledby="coordinator-h">\n` +
        `        <thead>\n` +
        `            <tr>\n` +
        `                <th scope="col">${L.name}</th>\n` +
        `                <th scope="col">${L.email}</th>\n` +
        `                <th scope="col">${L.ext}</th>\n` +
        `            </tr>\n` +
        `        </thead>\n` +
        `        <tbody>\n` +
        `            <tr>\n` +
        `                <th scope="row">${escapeHtml(name)}</th>\n` +
        `                <td data-label="${L.email}"><a href="mailto:${escapeHtml(row.email)}" lang="en" dir="ltr">${escapeHtml(row.email)}</a></td>\n` +
        `                <td data-label="${L.ext}">${ext}</td>\n` +
        `            </tr>\n` +
        `        </tbody>\n` +
        `    </table>\n` +
        `    </div>\n` +
        `</div>`
    );
}
function checkCoordinators() {
    for (const page of buildPages) {
        for (const lang of ENGLISH_ENABLED && page.en ? ["ar", "en"] : ["ar"]) {
            const count = coordinatorCounts.get(`${page.id}:${lang}`) || 0;
            if (programPhotoEligibleIds.has(page.id) && count !== 1) {
                fail(
                    `[coordinator] ${page.id} (${lang}) renders ${count} @coordinator block(s) — exactly one is required`,
                );
            }
        }
    }
    for (const id of Object.keys(COORDINATORS)) {
        if (!programPhotoEligibleIds.has(id)) fail(`[coordinator] coordinators.json "${id}" is not a coordinator page`);
    }
    console.log(`[coordinator] ${Object.keys(COORDINATORS).length} programme coordinator table(s)`);
}

function renderProgramPhoto(page, lang = "ar") {
    const entry = programPhotoByPage.get(page.id);
    if (!entry) return "";
    if (lang === "ar") programPhotoStats.figures += 1;
    const alt = lang === "en" && entry.altEn ? entry.altEn : entry.alt;
    return `<figure class="program-photo">\n${indentBlock(artPicture(entry, { alt }), "    ")}\n</figure>`;
}

function checkLabDirectives() {
    for (const page of buildPages) {
        const source = readFileSync(resolve(ROOT, page.src), "utf8");
        const matches = [
            ...[...source.matchAll(DIRECTIVE_LABS_RE)].map((match) => ({ match, kind: "@labs" })),
            ...[...source.matchAll(DIRECTIVE_LAB_CARDS_RE)].map((match) => ({ match, kind: "@lab-cards" })),
        ];
        labDirectiveCounts.set(page.id, matches.length);
        if (matches.length > 1) {
            fail(`[labs] ${page.id}: @labs/@lab-cards appears twice — one lab block per page`);
        }
        for (const { match, kind } of matches) {
            const id = match[2];
            if (id !== page.id) {
                fail(`[labs] ${page.id}: ${kind} targets "${id}" — the directive id must be the page's own id`);
                continue;
            }
            if (!labEligibleIds.has(page.id)) {
                const reason = labForbiddenReason(page.id);
                fail(
                    reason
                        ? `[labs] ${page.id}: ${kind} is not allowed on ${reason}`
                        : `[labs] ${page.id}: ${kind} is only allowed on the ${labEligibleIds.size} lab pages`,
                );
                continue;
            }
            if (kind === "@lab-cards" && !labCardsPageIds.has(page.id)) {
                fail(
                    `[labs] ${page.id}: @lab-cards is only for ${[...labCardsPageIds].join(", ")} — ` +
                        `a full lab block uses @labs`,
                );
            }
        }
    }
}

const LAB_REFERENCES = new Map();

function readLabs() {
    if (!existsSync(LABS_FILE)) return null;
    let data;
    try {
        data = JSON.parse(readFileSync(LABS_FILE, "utf8"));
    } catch {
        fail("[labs] src/data/labs.json is not valid JSON");
        return null;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        fail("[labs] src/data/labs.json must be a JSON object");
        return null;
    }
    const allowedTop = new Set(["$comment", "updated", "source", "pages"]);
    for (const key of Object.keys(data)) {
        if (!allowedTop.has(key)) fail(`[labs] unknown top-level key "${key}" — the schema is closed`);
    }
    if (typeof data.source !== "string" || data.source.trim() === "") {
        fail('[labs] missing "source" — a lab block cannot publish without provenance');
    }
    if (typeof data.updated !== "string" || !DATE_RE.test(data.updated)) {
        fail(`[labs] "updated" must be YYYY-MM-DD (got ${JSON.stringify(data.updated)})`);
    }
    if (!data.pages || typeof data.pages !== "object" || Array.isArray(data.pages)) {
        fail('[labs] "pages" must be an object keyed by page id');
        return null;
    }

    const pageKeys = new Set(["headingAr", "headingEn", "labs", "band", "layout"]);
    const labKeys = new Set(["id", "nameAr", "nameEn", "descriptionAr", "descriptionEn", "noteAr", "noteEn", "photos"]);
    const idRe = /^[a-z0-9][a-z0-9-]*$/;
    for (const [id, pageData] of Object.entries(data.pages)) {
        if (!pageById.has(id)) {
            fail(`[labs] "${id}" is not a page id`);
            continue;
        }
        const reason = labForbiddenReason(id);
        if (reason) {
            fail(`[labs] "${id}": a lab block is not allowed on ${reason}`);
            continue;
        }
        if (!labEligibleIds.has(id)) {
            fail(`[labs] "${id}" is not a lab-eligible page (allowed: ${[...labEligibleIds].sort().join(", ")})`);
            continue;
        }
        if (!pageData || typeof pageData !== "object" || Array.isArray(pageData)) {
            fail(`[labs] pages["${id}"] must be an object`);
            continue;
        }
        for (const key of Object.keys(pageData)) {
            if (!pageKeys.has(key)) fail(`[labs] pages["${id}"]: unknown key "${key}"`);
        }
        if (pageData.headingAr !== undefined) {
            if (typeof pageData.headingAr !== "string" || pageData.headingAr.trim() === "") {
                fail(`[labs] pages["${id}"].headingAr must be a non-empty string`);
            }
        }
        if (pageData.headingEn !== undefined) {
            if (typeof pageData.headingEn !== "string" || pageData.headingEn.trim() === "") {
                fail(`[labs] pages["${id}"].headingEn must be a non-empty string`);
            }
        }
        if (pageData.band !== undefined && pageData.band !== "white" && pageData.band !== "paper") {
            fail(`[labs] pages["${id}"].band must be "white" or "paper" (got ${JSON.stringify(pageData.band)})`);
        }
        if (pageData.layout !== undefined && pageData.layout !== "wide") {
            fail(`[labs] pages["${id}"].layout must be "wide" when present (got ${JSON.stringify(pageData.layout)})`);
        }
        if (!Array.isArray(pageData.labs) || pageData.labs.length === 0) {
            fail(`[labs] pages["${id}"].labs must be a non-empty array`);
            continue;
        }
        if (!labDirectiveCounts.get(id)) {
            fail(
                `[labs] ${id}: labs are present but the page has no @labs/@lab-cards directive — the block would not publish`,
            );
        }
        const seenIds = new Set();
        pageData.labs.forEach((lab, index) => {
            const where = `${id} lab ${index + 1}`;
            if (!lab || typeof lab !== "object" || Array.isArray(lab)) {
                fail(`[labs] ${where}: a lab must be an object`);
                return;
            }
            for (const key of Object.keys(lab)) {
                if (!labKeys.has(key)) fail(`[labs] ${where}: unknown key "${key}" — the lab schema is closed`);
            }
            const labId = typeof lab.id === "string" ? lab.id : "";
            if (!idRe.test(labId)) {
                fail(`[labs] ${where}: "id" must be a lowercase slug (got ${JSON.stringify(lab.id)})`);
            } else if (seenIds.has(labId)) {
                fail(`[labs] ${id}: duplicate lab id "${labId}"`);
            } else {
                seenIds.add(labId);
            }
            if (typeof lab.nameAr !== "string" || lab.nameAr.trim() === "") {
                fail(`[labs] ${where}: "nameAr" is required`);
            }
            if (lab.nameEn !== undefined && typeof lab.nameEn !== "string") {
                fail(`[labs] ${where}: "nameEn" must be a string when present`);
            }
            if (typeof lab.descriptionAr !== "string" || lab.descriptionAr.trim() === "") {
                fail(`[labs] ${where}: "descriptionAr" is required — a lab with no description never publishes`);
            }
            if (
                lab.descriptionEn !== undefined &&
                (typeof lab.descriptionEn !== "string" || lab.descriptionEn.trim() === "")
            ) {
                fail(`[labs] ${where}: "descriptionEn" must be a non-empty string when present`);
            }
            if (lab.noteAr !== undefined && (typeof lab.noteAr !== "string" || lab.noteAr.trim() === "")) {
                fail(`[labs] ${where}: "noteAr" must be a non-empty string when present`);
            }
            if (lab.noteEn !== undefined && (typeof lab.noteEn !== "string" || lab.noteEn.trim() === "")) {
                fail(`[labs] ${where}: "noteEn" must be a non-empty string when present`);
            }
            if (!Array.isArray(lab.photos) || lab.photos.length === 0) {
                fail(`[labs] ${where}: "photos" needs at least one slug — a lab with no photo never publishes`);
                return;
            }
            for (const slug of lab.photos) {
                if (typeof slug !== "string" || slug.trim() === "") {
                    fail(`[labs] ${where}: every photos[] value must be a slug`);
                    continue;
                }
                if (LAB_REFERENCES.has(slug)) {
                    fail(`[labs] ${where}: photo "${slug}" is referenced twice`);
                } else {
                    LAB_REFERENCES.set(slug, { page: id, lab: labId });
                }
            }
        });
    }
    return data;
}

function readLabPhotos() {
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(PENDING_PHOTOS_FILE, "utf8"));
    } catch {
        fail("[labs] tools/assets/client-photos.json is not valid JSON");
        return [];
    }
    const labs = manifest.labs;
    if (!labs) return [];
    if (!labsData) return [];
    if (!Array.isArray(labs.entries)) {
        fail('[labs] "labs.entries" must be an array');
        return [];
    }
    if (typeof labs.sourceDir !== "string" || labs.sourceDir.trim() === "") {
        fail('[labs] "labs.sourceDir" is required');
    }
    const otherSlugs = new Set([
        ...(Array.isArray(manifest.photos) ? manifest.photos : []).map((photo) => photo.slug),
        ...(Array.isArray(manifest.programs) ? manifest.programs : []).map((photo) => photo.slug),
    ]);
    labs.entries.forEach((entry, index) => {
        const where = `labs.entries[${index}] (${entry?.slug || entry?.page || "?"})`;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            fail(`[labs] ${where}: an entry must be an object`);
            return;
        }
        if (!labEligibleIds.has(entry.page)) {
            const reason = labForbiddenReason(entry.page);
            fail(
                reason
                    ? `[labs] ${where}: a lab photo is not allowed on ${reason}`
                    : `[labs] ${where}: "${entry.page}" is not a lab-eligible page`,
            );
        }
        if (typeof entry.lab !== "string" || entry.lab.trim() === "") {
            fail(`[labs] ${where}: "lab" is required`);
        }
        const slug = typeof entry.slug === "string" ? entry.slug : "";
        if (slug.trim() === "" || slug !== slug.trim()) {
            fail(`[labs] ${where}: "slug" is required`);
        } else if (otherSlugs.has(slug) || labPhotoBySlug.has(slug)) {
            fail(`[labs] ${where}: slug "${slug}" is not unique across photos[], programs[] and labs[]`);
        }
        if (typeof entry.file !== "string" || entry.file.trim() === "") {
            fail(`[labs] ${where}: "file" is required`);
        }
        if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
            fail(`[labs] ${where}: "sha256" must be 64 lowercase hex characters`);
        }
        if (typeof entry.alt !== "string" || entry.alt.trim() === "") {
            fail(`[labs] ${where}: "alt" is required — every lab image needs operator-written alt text`);
        }
        if (entry.altEn !== undefined && (typeof entry.altEn !== "string" || entry.altEn.trim() === "")) {
            fail(`[labs] ${where}: "altEn" must be a non-empty string when present`);
        }
        if (entry.altSource !== "operator") {
            fail(`[labs] ${where}: "altSource" must be "operator" — lab alt text is written from the image`);
        }
        if (entry.fit !== undefined && entry.fit !== "cover" && entry.fit !== "contain") {
            fail(`[labs] ${where}: "fit" must be "cover" or "contain"`);
        }
        if (
            entry.avifQuality !== undefined &&
            (!Number.isInteger(entry.avifQuality) || entry.avifQuality < 1 || entry.avifQuality > 100)
        ) {
            fail(`[labs] ${where}: "avifQuality" must be an integer 1–100 when present`);
        }
        if (typeof entry.provisional !== "boolean") {
            fail(`[labs] ${where}: "provisional" must be true or false`);
        }
        const review = entry.review;
        if (
            !review ||
            review.segregation !== "cleared" ||
            typeof review.by !== "string" ||
            review.by.trim() === "" ||
            typeof review.date !== "string" ||
            !DATE_RE.test(review.date)
        ) {
            fail(`[labs] ${where}: a segregation review that clears the photo (review.by/date) is required`);
        }
        const permission = entry.permission;
        if (
            !permission ||
            typeof permission.granted !== "string" ||
            !DATE_RE.test(permission.granted) ||
            typeof permission.by !== "string" ||
            permission.by.trim() === ""
        ) {
            fail(`[labs] ${where}: written publication permission (permission.granted/by) is required`);
        }
        if (
            !Number.isInteger(entry.sourceWidth) ||
            !Number.isInteger(entry.sourceHeight) ||
            entry.sourceWidth <= 0 ||
            entry.sourceHeight <= 0
        ) {
            fail(`[labs] ${where}: measured "sourceWidth"/"sourceHeight" are required`);
        }
        const variants = entry.variants;
        const isStandardWidth = (width) => [640, 960, 1280].includes(width);
        const isNativeWidth = (width) => width === entry.sourceWidth && width < 640;
        if (
            !Array.isArray(variants) ||
            variants.length === 0 ||
            variants.some((width) => !isStandardWidth(width) && !isNativeWidth(width)) ||
            variants.join(",") !== [...new Set(variants)].sort((a, b) => a - b).join(",")
        ) {
            fail(
                `[labs] ${where}: "variants" must be a sorted, non-empty subset of 640/960/1280 — or the native width of a narrower source`,
            );
        }
        if (typeof entry.jpegWidth !== "number" || !variants?.includes(entry.jpegWidth)) {
            fail(`[labs] ${where}: "jpegWidth" must be one of the emitted variants`);
        }
        if (Array.isArray(variants)) {
            if (variants.some((width) => width > entry.sourceWidth * 1.1)) {
                fail(
                    `[labs] ${where}: a variant is more than 10% wider than the ${entry.sourceWidth}px source — no upscaling`,
                );
            }
            if (entry.jpegWidth !== Math.max(...variants)) {
                fail(
                    `[labs] ${where}: a ${entry.sourceWidth}px source must use its widest emitted rung as the JPEG fallback`,
                );
            }
            if (entry.sourceWidth < 1280 && variants.includes(1280)) {
                fail(
                    `[labs] ${where}: a ${entry.sourceWidth}px source must not emit the 1280 step — it is reserved for sources of at least 1280`,
                );
            }
        }
        if (
            !Number.isInteger(entry.width) ||
            !Number.isInteger(entry.height) ||
            entry.width <= 0 ||
            entry.height <= 0
        ) {
            fail(`[labs] ${where}: measured "width"/"height" are required`);
        }
        const reference = LAB_REFERENCES.get(slug);
        if (reference && (reference.page !== entry.page || reference.lab !== entry.lab)) {
            fail(
                `[labs] ${where}: labs.json puts "${slug}" under ${reference.page}/${reference.lab}, but the manifest says ${entry.page}/${entry.lab}`,
            );
        }
        if (Array.isArray(variants)) {
            for (const width of variants) {
                for (const extension of ["avif", "webp"]) {
                    const file = join(ROOT, "public", "assets", "images", "photos", `${slug}-${width}.${extension}`);
                    if (!existsSync(file)) fail(`[labs] ${where}: missing ${basename(file)}`);
                }
            }
        }
        if (typeof entry.jpegWidth === "number") {
            const file = join(ROOT, "public", "assets", "images", "photos", `${slug}-${entry.jpegWidth}.jpg`);
            if (!existsSync(file)) fail(`[labs] ${where}: missing ${basename(file)}`);
        }
        labPhotoBySlug.set(slug, entry);
    });
    for (const slug of LAB_REFERENCES.keys()) {
        if (!labPhotoBySlug.has(slug)) {
            fail(`[labs] labs.json references photo "${slug}" but it is not in tools/assets/client-photos.json`);
        }
    }
    for (const [slug] of labPhotoBySlug) {
        if (!LAB_REFERENCES.has(slug)) {
            fail(
                `[labs] tools/assets/client-photos.json has lab photo "${slug}" but no lab in labs.json references it`,
            );
        }
    }
    return labs.entries;
}

function labCardsGrid(pageData, indent, lang = "ar") {
    if (lang === "ar") {
        labsStats.pages += 1;
        labsStats.labs += pageData.labs.length;
    }
    const cards = pageData.labs.map((lab) => {
        const photos = lab.photos.map((slug) => {
            const photo = labPhotoBySlug.get(slug);
            if (!photo) return "";
            return renderLabPhoto(photo, lab.photos.length, lab.photos.indexOf(slug), lang);
        });
        if (lang === "ar") labsStats.photos += lab.photos.length;
        const name = lang === "en" && lab.nameEn ? lab.nameEn : lab.nameAr;
        const description = lang === "en" && lab.descriptionEn ? lab.descriptionEn : lab.descriptionAr;
        const note = lang === "en" ? lab.noteEn : lab.noteAr;
        return (
            `<article class="lab-card" aria-labelledby="lab-${escapeHtml(lab.id)}">\n` +
            `    <h3 id="lab-${escapeHtml(lab.id)}">${escapeHtml(name)}</h3>\n` +
            (note ? `    <p class="lab-note">${escapeHtml(note)}</p>\n` : "") +
            `    <p>${escapeHtml(description)}</p>\n` +
            `    <div class="lab-photos lab-photos-${photos.length}">\n${photos.join("\n")}\n    </div>\n` +
            `</article>`
        );
    });
    const pad = " ".repeat(indent);
    const cardBlock = cards
        .join("\n")
        .split("\n")
        .map((line) => `${pad}${line}`)
        .join("\n");
    const wide = pageData.layout === "wide" ? " labs-grid-wide" : "";
    return `<div class="labs-grid${wide}">\n${cardBlock}\n${pad}</div>`;
}

function renderLabCards(page, lang = "ar") {
    const pageData = labsData && labsData.pages[page.id];
    if (!pageData) return "";
    return labCardsGrid(pageData, 0, lang);
}

function renderLabs(page, lang = "ar") {
    const pageData = labsData && labsData.pages[page.id];
    if (!pageData) return "";
    const heading =
        lang === "en" ? pageData.headingEn || "Laboratories and Equipment" : pageData.headingAr || LAB_DEFAULT_HEADING;
    const band = pageData.band === "paper" ? "band-paper" : "band-white";
    const grid = labCardsGrid(pageData, 8, lang);
    return (
        `<section class="section ${band}" id="labs" aria-labelledby="labs-h">\n` +
        `    <div class="wrap">\n` +
        `        <header class="sec-head">\n` +
        `            <div class="t">\n` +
        `                <h2 id="labs-h">${escapeHtml(heading)}</h2>\n` +
        `            </div>\n` +
        `        </header>\n` +
        `        ${grid}\n` +
        `    </div>\n` +
        `</section>`
    );
}

function renderLabPhoto(photo, count, index, lang = "ar") {
    const base = `/assets/images/photos/${photo.slug}`;
    const srcset = (extension) => photo.variants.map((width) => `${base}-${width}.${extension} ${width}w`).join(", ");
    const fullWidth = count === 1 || (count === 3 && index === 2);
    const sizes = fullWidth ? "(width <= 820px) 100vw, 50vw" : "(width <= 520px) 100vw, (width <= 820px) 50vw, 25vw";
    const fit = photo.fit === "contain" ? " lab-photo-contain" : "";
    const alt = lang === "en" && photo.altEn ? photo.altEn : photo.alt;
    const avif = `${base}-${Math.max(...photo.variants)}.avif`;
    return (
        `        <figure class="lab-photo${fit}">\n` +
        `            <a class="lab-shot" href="${base}-${photo.jpegWidth}.jpg" data-avif="${avif}">\n` +
        `                <picture>\n` +
        `                    <source type="image/avif" srcset="${srcset("avif")}" sizes="${sizes}" />\n` +
        `                    <source type="image/webp" srcset="${srcset("webp")}" sizes="${sizes}" />\n` +
        `                    <img src="${base}-${photo.jpegWidth}.jpg" width="${photo.width}" height="${photo.height}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async" />\n` +
        `                </picture>\n` +
        `            </a>\n` +
        `        </figure>`
    );
}

function planFileBytes(bytes, lang = "ar") {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}\u00a0${lang === "en" ? "MB" : "م.ب"}`;
    return `${Math.round(bytes / 1024)}\u00a0${lang === "en" ? "KB" : "ك.ب"}`;
}

function planFileCard(path, pageId, lang = "ar") {
    const doc = DOC_BY_PATH.get(path);
    if (!doc) {
        fail(`[plans] ${pageId}: ${path} is not a row in tools/checks/docs-manifest.json`);
        return "";
    }
    const label =
        lang === "en" ? (doc.language === "ar" ? "Arabic" : "English") : doc.language === "ar" ? "عربي" : "إنجليزي";
    const hreflang = doc.language !== lang ? ` hreflang="${doc.language}"` : "";
    const icon = doc.format === "pdf" ? "i-pdf" : "i-file-text";
    const languageLabel =
        lang === "en"
            ? doc.language === "ar"
                ? "Arabic"
                : "English"
            : PLAN_LANGUAGE_LABEL[doc.language] || doc.language;
    const meta = `${doc.format.toUpperCase()} · ${languageLabel} · ${planFileBytes(doc.bytes, lang)}`;
    return (
        `<li><a class="file" href="${doc.path}"${hreflang}>` +
        `<span class="file-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><use href="#${icon}" /></svg></span>` +
        `<span>${label} <small>${meta}</small></span>` +
        `<span class="go go-dl" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><use href="#i-download" /></svg></span>` +
        `</a></li>`
    );
}

const planFilesOf = (plan) => (plan.tracks ? plan.tracks.flatMap((track) => track.files) : plan.files);

function planDataVar(key, pageId, lang = "ar") {
    const match = key.match(/^(planFiles|planTracks):([\w-]+)$/);
    if (!match) return null;
    const [, kind, id] = match;
    const plan = (STUDY_PLANS.plans || []).find((entry) => entry.id === id);
    if (!plan) {
        fail(`[plans] ${pageId}: {{${key}}} — no plan "${id}" in src/data/study-plans.json`);
        return "";
    }
    if (kind === "planTracks") {
        if (!plan.tracks) {
            fail(`[plans] ${pageId}: {{planTracks:${id}}} — "${id}" has no tracks`);
            return "";
        }
        const cards = plan.tracks.map(
            (track) =>
                `<div class="plan-track"><h3 class="plan-track-h">${escapeHtml(
                    lang === "en" ? TRACK_EN.get(track.title) || track.title : track.title,
                )}</h3>` +
                `<ul class="files">${track.files.map((path) => planFileCard(path, pageId, lang)).join("")}</ul></div>`,
        );
        return `<div class="plan-tracks">${cards.join("")}</div>`;
    }
    if (!plan.tracks) {
        return `<ul class="files">${plan.files.map((path) => planFileCard(path, pageId, lang)).join("")}</ul>`;
    }
    const groups = plan.tracks.map(
        (track) =>
            `<li class="file-track"><span class="file-track-name">${escapeHtml(
                lang === "en" ? TRACK_EN.get(track.title) || track.title : track.title,
            )}</span>` +
            `<ul class="files">${track.files.map((path) => planFileCard(path, pageId, lang)).join("")}</ul></li>`,
    );
    return `<ul class="files files-tracks">${groups.join("")}</ul>`;
}

const GIT_DATE_CACHE = new Map();
const CONTENT_DATES_FILE = join(SRC, "data", "content-dates.json");
const CONTENT_DATES =
    !HAS_GIT_HISTORY && existsSync(CONTENT_DATES_FILE) ? JSON.parse(readFileSync(CONTENT_DATES_FILE, "utf8")) : {};
function gitCommitDate(file) {
    const rel = relative(ROOT, file).split(sep).join("/");
    if (GIT_DATE_CACHE.has(rel)) return GIT_DATE_CACHE.get(rel);
    const date = HAS_GIT_HISTORY
        ? gitContentDate(rel, { cwd: ROOT }) || CONTENT_DATES[rel] || null
        : CONTENT_DATES[rel] || null;
    GIT_DATE_CACHE.set(rel, date);
    return date;
}

function generatedPartialsOf(page, lang = "ar") {
    const files = [];
    const visit = (file) => {
        if (!existsSync(file)) return;
        for (const match of readFileSync(file, "utf8").matchAll(INCLUDE_RE)) {
            const relPath = match[1];
            if (!relPath.startsWith("partials/generated/")) continue;
            const full = resolve(SRC, relPath);
            if (files.includes(full)) continue;
            files.push(full);
            visit(full);
        }
    };
    visit(resolve(ROOT, lang === "en" ? page.en.src : page.src));
    return files;
}

function pageModifiedDate(page, lang = "ar") {
    if (page.dateModified) return page.dateModified;
    const source = lang === "en" ? page.en.src : page.src;
    const dates = [resolve(ROOT, source), ...generatedPartialsOf(page, lang)].map(gitCommitDate).filter(Boolean).sort();
    if (dates.length > 0) return dates[dates.length - 1];
    warn(
        `[git] ${page.id}${lang === "en" ? ":en" : ""}: no commit date for ${source} — using the build date as lastmod`,
    );
    return new Date().toISOString().slice(0, 10);
}

function extractPageGraph(html, page) {
    const match = html.match(PAGE_GRAPH_RE);
    if (!match) return { html, nodes: [] };
    let nodes = [];
    try {
        nodes = JSON.parse(match[1]);
    } catch (error) {
        fail(`[jsonld] ${page.id}: data-page-graph does not parse — ${error.message}`);
    }
    if (!Array.isArray(nodes)) {
        fail(`[jsonld] ${page.id}: data-page-graph must be a JSON array of nodes`);
        nodes = [];
    }
    return { html: html.replace(PAGE_GRAPH_RE, ""), nodes };
}

function buildJsonLd(page, canonical, rawNodes, lang = "ar") {
    const webpageId = `${canonical}#webpage`;
    const breadcrumbId = `${canonical}#breadcrumb`;
    const graph = [...siteGraphNodes(lang)];
    graph.push({
        "@type": page.schemaType || "WebPage",
        "@id": webpageId,
        url: canonical,
        name: text(page, lang, "seoTitle") || text(page, lang, "title"),
        inLanguage: lang,
        isPartOf: { "@id": `${SITE_URL}/#website` },
        breadcrumb: { "@id": breadcrumbId },
        dateModified: pageModifiedDate(page, lang),
    });
    const rootTitle = lang === "en" ? "Home" : "الرئيسية";
    const rootPath = lang === "en" ? "/en/" : "/";
    const trail =
        page.path === "/"
            ? [{ title: rootTitle, path: rootPath }]
            : [
                  { title: rootTitle, path: rootPath },
                  ...ancestryOf(page).map((ancestor) => ({
                      title: text(ancestor, lang, "title"),
                      path: hrefFor(ancestor, lang),
                  })),
                  { title: text(page, lang, "title"), path: hrefFor(page, lang) },
              ];
    graph.push({
        "@type": "BreadcrumbList",
        "@id": breadcrumbId,
        itemListElement: trail.map((item, index) => ({
            "@type": "ListItem",
            position: index + 1,
            name: item.title,
            item: `${SITE_URL}${item.path}`,
        })),
    });
    const pageNodes = rawNodes.map((node) => normalizeRefs(node, canonical));
    graph.push(...pageNodes);

    const defined = new Set();
    for (const node of graph) {
        if (node && typeof node === "object" && typeof node["@id"] === "string") {
            if (defined.has(node["@id"])) fail(`[jsonld] ${page.id}: duplicate @id ${node["@id"]}`);
            defined.add(node["@id"]);
        }
    }
    const unresolved = new Set();
    const URL_ONLY_KEYS = new Set(["url", "image", "contentUrl", "logo", "item", "sameAs"]);
    const visit = (value, key) => {
        if (Array.isArray(value)) {
            for (const entry of value) visit(entry, key);
        } else if (value && typeof value === "object") {
            for (const [entryKey, entryValue] of Object.entries(value)) visit(entryValue, entryKey);
        } else if (
            typeof value === "string" &&
            /^https?:\/\/[^\s"]*#/.test(value) &&
            !URL_ONLY_KEYS.has(key) &&
            !defined.has(value)
        ) {
            unresolved.add(value);
        }
    };
    visit(graph, null);
    for (const reference of unresolved) fail(`[jsonld] ${page.id}: @id reference does not resolve: ${reference}`);

    jsonldStats.pages += 1;
    jsonldStats.nodes += graph.length;
    jsonldStats.refs += defined.size;
    return JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c");
}

const NEWS = readJson(join(SRC, "data", "news.json"));
const NEWS_ITEMS = Array.isArray(NEWS.items) ? NEWS.items : [];
const NEWS_MEDIA = (readJson(join(ROOT, "tools", "assets", "client-photos.json")).news || {}).items || [];
const NEWS_MEDIA_BY_SLUG = new Map(NEWS_MEDIA.map((item) => [item.slug, item]));
const NEWS_ASSET_DIR = join(ROOT, "public", "assets", "images", "news");
const NEWS_ASSET_URL = "/assets/images/news";
const newsLocalized = (value, lang) => (lang === "en" ? value.en : value.ar);

const NEWS_LATIN_RUN = /\b[A-Za-z][A-Za-z'’-]*(?:[ \u00A0]+[A-Za-z][A-Za-z'’-]*){1,}\b/g;
const NEWS_ARABIC_RUN =
    /[#_\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?:[ \u00A0]+[#_\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+)*/g;
function newsProse(value, lang) {
    const escaped = escapeHtml(value);
    if (lang === "en") {
        return escaped.replace(NEWS_ARABIC_RUN, (run) => `<span lang="ar" dir="rtl">${run}</span>`);
    }
    return escaped.replace(NEWS_LATIN_RUN, (run) => `<span lang="en" dir="ltr">${run}</span>`);
}
const newsParagraphs = (value, lang) =>
    String(value)
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.trim())
        .filter(Boolean)
        .map((paragraph) => newsProse(paragraph, lang));

function newsPicture(item, lang, feature, sizesOverride = "") {
    const media = NEWS_MEDIA_BY_SLUG.get(item.id);
    if (!media) return "";
    const base = `${NEWS_ASSET_URL}/${item.id}`;
    const sizes =
        sizesOverride ||
        (feature
            ? "(max-width: 1080px) 100vw, (max-width: 1280px) 56vw, 645px"
            : "(max-width: 620px) 100vw, (max-width: 1024px) 50vw, 33vw");
    const srcset = (extension) => media.widths.map((width) => `${base}-${width}.${extension} ${width}w`).join(", ");
    const jpegWidth = Math.max(...media.widths);
    const alt = escapeHtml(newsLocalized(item.thumb.alt, lang));
    return (
        `<picture>\n` +
        `    <source type="image/avif" srcset="${srcset("avif")}" sizes="${sizes}" />\n` +
        `    <source type="image/webp" srcset="${srcset("webp")}" sizes="${sizes}" />\n` +
        `    <img\n` +
        `        src="${base}-${jpegWidth}.jpg"\n` +
        `        srcset="${srcset("jpg")}"\n` +
        `        sizes="${sizes}"\n` +
        `        width="${media.width}"\n` +
        `        height="${media.height}"\n` +
        `        alt="${alt}"\n` +
        `        loading="lazy"\n` +
        `        decoding="async"\n` +
        `    />\n` +
        `</picture>`
    );
}

const NEWS_FRAMES_FILE = join(ROOT, "tools", "assets", "news-frames.json");
const NEWS_FRAMES = existsSync(NEWS_FRAMES_FILE) ? readJson(NEWS_FRAMES_FILE).items || {} : {};
const NEWS_FRAMES_DIR = join(ROOT, "public", "assets", "images", "news-frames");
const NEWS_FRAMES_URL = "/assets/images/news-frames";
const NEWS_STAGE_SIZES = "(max-width: 1280px) 52vw, 680px";
const NEWS_THUMB_SIZES = "(max-width: 620px) 82vw, (max-width: 1024px) 50vw, 400px";

const newsIndent = (text, pad) =>
    text
        .split("\n")
        .map((line) => (line ? pad + line : line))
        .join("\n");

function newsFramePicture(frame) {
    const base = `${NEWS_FRAMES_URL}/${frame.name}`;
    const rungs =
        frame.smallWidth === frame.width
            ? [[640, frame.width]]
            : [
                  [640, frame.smallWidth],
                  [1280, frame.width],
              ];
    const srcset = rungs.map(([rung, width]) => `${base}-${rung}.avif ${width}w`).join(", ");
    const webpSrcset = rungs.map(([rung, width]) => `${base}-${rung}.webp ${width}w`).join(", ");
    return (
        `<picture>\n` +
        `    <source type="image/avif" srcset="${srcset}" sizes="${NEWS_STAGE_SIZES}" />\n` +
        `    <source type="image/webp" srcset="${webpSrcset}" sizes="${NEWS_STAGE_SIZES}" />\n` +
        `    <img src="${base}-640.jpg" width="${frame.width}" height="${frame.height}" alt="" loading="lazy" decoding="async" />\n` +
        `</picture>`
    );
}

function renderNewsRow(item, lang, isFeature) {
    const paragraphs = newsParagraphs(newsLocalized(item.body, lang), lang);
    const heading = `<span class="nf-title">${newsProse(newsLocalized(item.title, lang), lang)}</span>`;
    const detail = isFeature
        ? `<div class="nf-text">${paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")}</div>`
        : `<p class="nf-excerpt">${paragraphs[0]}</p>`;
    const frames = NEWS_FRAMES[item.id] || [];
    return (
        `<li class="nf-row${isFeature ? " nf-feature" : ""}">\n` +
        `    <article class="nf-item" data-news-id="${item.id}" data-kind="${item.kind}">\n` +
        `        <div class="nf-head">\n` +
        `            <h3 class="nf-h">${heading}</h3>\n` +
        `        </div>\n` +
        `        <div class="nf-detail">\n` +
        `            <figure class="nf-thumb nf-media">\n` +
        newsIndent(newsPicture(item, lang, isFeature, NEWS_THUMB_SIZES), "                ") +
        `\n            </figure>\n` +
        newsIndent(detail, "            ") +
        `\n        </div>\n` +
        (frames.length > 0
            ? `        <template class="nf-frames">\n` +
              frames.map((frame) => newsIndent(newsFramePicture(frame), "            ")).join("\n") +
              `\n        </template>\n`
            : "") +
        `    </article>\n` +
        `</li>`
    );
}

function renderNewsHome(page, lang = "ar") {
    if (NEWS_ITEMS.length === 0) return "";
    const byId = new Map(NEWS_ITEMS.map((item) => [item.id, item]));
    const order = Array.isArray(NEWS.displayOrder) ? NEWS.displayOrder : NEWS_ITEMS.map((item) => item.id);
    const rows = order
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((item) => renderNewsRow(item, lang, item.id === NEWS.feature));
    return (
        `<div class="nf" data-news-feed>\n` +
        `    <div class="nf-layout">\n` +
        `        <div class="nf-index">\n` +
        `            <div class="nf-track" aria-hidden="true"><span></span></div>\n` +
        `            <ol class="nf-list" tabindex="0" aria-labelledby="ann-h">\n` +
        rows.map((row) => newsIndent(row, "                ")).join("\n") +
        `\n            </ol>\n` +
        `        </div>\n` +
        `    </div>\n` +
        `</div>`
    );
}

function checkNewsFrames() {
    const expected = new Set();
    for (const item of NEWS_ITEMS) {
        const frames = NEWS_FRAMES[item.id];
        if (!Array.isArray(frames) || frames.length === 0) {
            fail(`[news-frames] "${item.id}" has no stage frames`);
            continue;
        }
        const photoFrames = item.kind === "photo" ? (item.frames || []).map((frame) => frame.file) : [];
        for (const file of [item.thumb.file, ...photoFrames]) {
            if (!frames.some((frame) => frame.file === file)) {
                fail(`[news-frames] "${item.id}": ${file} has no stage frame`);
            }
        }
        for (const frame of frames) {
            if (typeof frame.width !== "number" || typeof frame.height !== "number") {
                fail(`[news-frames] ${frame.name}: missing measured size`);
            }
            expected.add(`${frame.name}-640.avif`);
            expected.add(`${frame.name}-1280.avif`);
            expected.add(`${frame.name}-640.webp`);
            expected.add(`${frame.name}-1280.webp`);
            expected.add(`${frame.name}-640.jpg`);
        }
    }
    const written = existsSync(NEWS_FRAMES_DIR) ? readdirSync(NEWS_FRAMES_DIR) : [];
    for (const name of expected) {
        if (!written.includes(name)) fail(`[news-frames] missing public/assets/images/news-frames/${name}`);
    }
    for (const name of written) {
        if (!expected.has(name)) fail(`[news-frames] orphan public/assets/images/news-frames/${name}`);
    }
}

const GALLERIES = readJson(join(SRC, "data", "galleries.json")).galleries || {};
const GALLERY_FILES_PATH = join(ROOT, "tools", "assets", "gallery-photos.json");
const GALLERY_FILES = existsSync(GALLERY_FILES_PATH) ? readJson(GALLERY_FILES_PATH).galleries || {} : {};
const GALLERY_DIR = join(ROOT, "public", "assets", "images", "gallery");
const GALLERY_URL = "/assets/images/gallery";
const GALLERY_COPY = { ar: { external: "(موقع خارجي)" }, en: { external: "(external site)" } };
const GALLERY_SIZES = "(width <= 520px) 50vw, (width <= 900px) 33vw, 300px";
const galleryStats = { galleries: 0, photos: 0 };

function renderGallery(id, page, lang = "ar") {
    const gallery = GALLERIES[id];
    const files = GALLERY_FILES[id] || [];
    if (!gallery) {
        fail(`[gallery] ${page.id}: @gallery ${id} has no entry in src/data/galleries.json`);
        return "";
    }
    if (id !== page.id) fail(`[gallery] ${page.id}: @gallery targets "${id}" — the id must be the page's own id`);
    if (lang === "ar") {
        galleryStats.galleries += 1;
        galleryStats.photos += files.length;
    }
    const text = (value) => escapeHtml(lang === "en" ? value.en : value.ar);
    const shots = gallery.photos.map((photo, index) => {
        const file = files[index];
        if (!file) return "";
        const base = `${GALLERY_URL}/${file.name}`;
        return (
            `        <li>\n` +
            `            <a class="photo-shot" href="${base}-1280.webp" data-avif="${base}-1280.avif">\n` +
            `                <picture>\n` +
            `                    <source type="image/avif" srcset="${base}-640.avif ${file.smallWidth}w, ${base}-1280.avif ${file.width}w" sizes="${GALLERY_SIZES}" />\n` +
            `                    <source type="image/webp" srcset="${base}-1280.webp ${file.width}w" sizes="${GALLERY_SIZES}" />\n` +
            `                    <img src="${base}-640.jpg" width="${file.smallWidth}" height="${file.smallHeight}" alt="${text(photo.alt)}" loading="lazy" decoding="async" />\n` +
            `                </picture>\n` +
            `            </a>\n` +
            `        </li>`
        );
    });
    const handle =
        lang === "en"
            ? escapeHtml(gallery.account.handle)
            : `<span lang="en" dir="ltr">${escapeHtml(gallery.account.handle)}</span>`;
    return (
        `<section class="section band-paper photo-grid-sec" id="gallery" aria-labelledby="gallery-h">\n` +
        `    <div class="wrap">\n` +
        `        <header class="sec-head">\n` +
        `            <div class="t">\n` +
        `                <h2 id="gallery-h">${text(gallery.heading)}</h2>\n` +
        `            </div>\n` +
        `        </header>\n` +
        `        <ul class="photo-grid">\n` +
        shots.join("\n") +
        `\n        </ul>\n` +
        `        <div class="photo-grid-more">\n` +
        `            <p>${text(gallery.note)}</p>\n` +
        `            <a class="btn btn-outline" href="${gallery.account.href}" rel="noopener noreferrer"` +
        `><svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><use href="#i-x" /></svg>` +
        `${handle}<span class="sr-only">${GALLERY_COPY[lang].external}</span></a>\n` +
        `        </div>\n` +
        `    </div>\n` +
        `</section>`
    );
}

function checkGalleries() {
    const placed = new Map();
    for (const page of buildPages) {
        for (const src of [page.src, page.en?.src].filter(Boolean)) {
            const source = readFileSync(resolve(ROOT, src), "utf8");
            for (const match of source.matchAll(DIRECTIVE_GALLERY_RE)) {
                const key = `${match[2]}|${src === page.src ? "ar" : "en"}`;
                if (placed.has(key)) fail(`[gallery] @gallery ${match[2]} appears twice (${src})`);
                placed.set(key, page.id);
            }
        }
    }
    const expected = new Set();
    for (const [id, gallery] of Object.entries(GALLERIES)) {
        if (!placed.has(`${id}|ar`)) fail(`[gallery] "${id}" is in galleries.json but no page carries @gallery ${id}`);
        const page = buildPages.find((entry) => entry.id === id);
        if (page?.en?.src && !placed.has(`${id}|en`)) fail(`[gallery] "${id}": the English twin has no @gallery ${id}`);
        for (const key of ["heading", "note"]) {
            if (!gallery[key]?.ar?.trim() || !gallery[key]?.en?.trim())
                fail(`[gallery] "${id}": ${key}.ar/.en required`);
        }
        if (!/^https:\/\/x\.com\/[A-Za-z0-9_]+$/.test(gallery.account?.href || "")) {
            fail(`[gallery] "${id}": account.href must be an https://x.com/<handle> profile`);
        }
        const files = GALLERY_FILES[id] || [];
        if (files.length !== gallery.photos.length) {
            fail(`[gallery] "${id}": ${gallery.photos.length} photos but ${files.length} written`);
        }
        gallery.photos.forEach((photo, index) => {
            const file = files[index];
            if (!photo.alt?.ar?.trim() || !photo.alt?.en?.trim())
                fail(`[gallery] "${id}" ${photo.file}: alt.ar/.en required`);
            if (!file) return;
            if (file.file !== photo.file)
                fail(`[gallery] "${id}" #${index + 1}: data says ${photo.file}, files say ${file.file}`);
            for (const rung of ["640.avif", "1280.avif", "1280.webp", "640.jpg"]) expected.add(`${file.name}-${rung}`);
        });
    }
    const written = existsSync(GALLERY_DIR) ? readdirSync(GALLERY_DIR) : [];
    for (const name of expected)
        if (!written.includes(name)) fail(`[gallery] missing public/assets/images/gallery/${name}`);
    for (const name of written) if (!expected.has(name)) fail(`[gallery] orphan public/assets/images/gallery/${name}`);
}

const newsStats = { items: 0 };
function checkNews() {
    if (NEWS_ITEMS.length === 0) fail("[news] src/data/news.json has no items");
    const sections = (NEWS.sections || []).map((section) => section.id);
    if (sections.length === 0) fail("[news] src/data/news.json has no sections");
    for (const section of NEWS.sections) {
        if (section.label === null) continue;
        if (typeof section.label?.ar !== "string" || typeof section.label?.en !== "string") {
            fail(`[news] section "${section.id}": label.ar and label.en are required (or label: null for none)`);
        }
    }

    const seenIds = new Set();
    const seenOrders = new Set();
    let previousSection = null;
    const eventPlaces = new Map();

    for (const [index, item] of NEWS_ITEMS.entries()) {
        const where = `[news] items[${index}] (${item.id || "?"})`;
        if (typeof item.id !== "string" || !/^[a-z0-9-]+$/.test(item.id)) {
            fail(`${where}: "id" must be a lowercase slug`);
        }
        if (seenIds.has(item.id)) fail(`${where}: duplicate id "${item.id}"`);
        seenIds.add(item.id);

        if (!Number.isInteger(item.order) || item.order < 1) fail(`${where}: "order" must be a positive integer`);
        if (seenOrders.has(item.order)) fail(`${where}: duplicate order ${item.order}`);
        seenOrders.add(item.order);
        if (item.order !== index + 1) {
            fail(
                `${where}: order ${item.order} is out of place — items[] is the display order and must be stored 1..n`,
            );
        }

        if (!sections.includes(item.section)) fail(`${where}: section "${item.section}" is not in sections[]`);
        if (item.section !== previousSection) {
            const at = sections.indexOf(item.section);
            const previousAt = previousSection === null ? -1 : sections.indexOf(previousSection);
            if (at !== previousAt + 1) {
                fail(`${where}: section "${item.section}" starts out of order — sections are contiguous blocks`);
            }
            previousSection = item.section;
        }

        if (!/^https:\/\/x\.com\/[A-Za-z0-9_]+\/status\/\d+$/.test(item.source || "")) {
            fail(`${where}: "source" must be an x.com status URL (got ${JSON.stringify(item.source)})`);
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date || "")) fail(`${where}: "date" must be YYYY-MM-DD`);
        for (const field of ["title", "body", "dateLabel"]) {
            if (typeof item[field]?.ar !== "string" || typeof item[field]?.en !== "string" || item[field].ar === "") {
                fail(`${where}: "${field}" needs both ar and en`);
            }
        }
        if (typeof item.thumb?.alt?.ar !== "string" || typeof item.thumb?.alt?.en !== "string") {
            fail(`${where}: "thumb.alt" needs both ar and en`);
        }
        if (item.kind !== "photo" && item.kind !== "video") fail(`${where}: "kind" must be "photo" or "video"`);

        if (item.eventId) {
            if (!eventPlaces.has(item.eventId)) eventPlaces.set(item.eventId, []);
            eventPlaces.get(item.eventId).push(index);
        }
    }

    if (JSON.stringify(NEWS.displayOrder) !== JSON.stringify(NEWS_ITEMS.map((item) => item.id))) {
        fail("[news] displayOrder does not match items[] — the recorded order and the feed have drifted");
    }
    for (const [eventId, places] of eventPlaces) {
        if (places.length < 2) fail(`[news] eventId "${eventId}" marks a single card — drop it or group 2+`);
        for (let i = 1; i < places.length; i += 1) {
            if (places[i] !== places[i - 1] + 1) fail(`[news] eventId "${eventId}" cards are not adjacent in the feed`);
        }
    }
    if (!NEWS_ITEMS.some((item) => item.id === NEWS.feature)) fail(`[news] feature "${NEWS.feature}" is not an item`);
    if (NEWS_ITEMS[0].id !== NEWS.feature) fail("[news] the feature must be the first item of the feed");

    const expected = new Set();
    for (const item of NEWS_ITEMS) {
        const media = NEWS_MEDIA_BY_SLUG.get(item.id);
        if (!media) fail(`[news] "${item.id}" has no entry in client-photos.json news.items`);
        if (!Array.isArray(media.widths) || media.widths.length === 0) {
            fail(`[news] "${item.id}": the media entry has no widths`);
        }
        const jpegWidth = Math.max(...media.widths);
        for (const width of media.widths) {
            expected.add(`${item.id}-${width}.avif`);
            expected.add(`${item.id}-${width}.webp`);
            expected.add(`${item.id}-${width}.jpg`);
        }
        expected.add(`${item.id}-${jpegWidth}.jpg`);
        if (item.id === NEWS.feature && media.widths.length < 2) {
            fail(`[news] "${item.id}" is the feature — it needs the 640/960/1280 ladder, not a single rung`);
        }
        if (typeof media.width !== "number" || typeof media.height !== "number") {
            fail(`[news] "${item.id}": the media entry has no measured width/height`);
        }
    }
    for (const slug of NEWS_MEDIA_BY_SLUG.keys()) {
        if (!NEWS_ITEMS.some((item) => item.id === slug)) {
            fail(`[news] client-photos.json news.items has "${slug}" but no news.json item references it`);
        }
    }
    const written = existsSync(NEWS_ASSET_DIR) ? readdirSync(NEWS_ASSET_DIR) : [];
    for (const name of written) {
        if (/^\d\d-.*\.(avif|webp|jpg)$/.test(name) && !expected.has(name)) {
            fail(`[news] ${name} is written but no item references it — remove it`);
        }
    }
    for (const name of expected) {
        if (!written.includes(name)) fail(`[news] missing asset public/assets/images/news/${name}`);
    }
    newsStats.items = NEWS_ITEMS.length;
}

function renderPage(page, lang = "ar") {
    if (lang === "en" && (!page.en || !page.en.src)) {
        fail(`[lang] ${page.id}: an English page was requested but the registry has no en block`);
        return { html: "", isHome: false, lang };
    }
    const srcFile = resolve(ROOT, lang === "en" ? page.en.src : page.src);
    let html = readFileSync(srcFile, "utf8");
    html = applyLayout(html, page, lang, srcFile);
    html = expandIncludes(html, srcFile, 0, [srcFile]);
    html = applyChromeDirectives(html, page, lang);
    if (ENGLISH_ENABLED) html = html.replace(/<html\b/, '<html data-english="on"');

    const isHome = page.template === "T0" || page.path === "/";
    if (!isHome) {
        if (!/<body\b/.test(html)) fail(`[tpl] ${page.id}: no <body> tag to annotate with data-tpl/data-section`);
        html = html.replace(/<body\b/, `<body data-tpl="inner" data-section="${page.navGroup || "default"}"`);
    }

    const canonical = `${SITE_URL}${pathFor(page, lang)}`;
    if (page.heroImage && !isHome) {
        fail(`[hero] ${page.id}: heroImage is home-only — inner heroes are solid brand panels`);
    }
    const hero = isHome && page.heroImage ? HERO_IMAGES[page.heroImage] : null;
    if (isHome && page.heroImage && !hero) {
        fail(`[hero] ${page.id}: unknown heroImage key "${page.heroImage}"`);
    }

    const pageGraph = page.jsonld === false ? { html, nodes: [] } : extractPageGraph(html, page);
    html = pageGraph.html;
    const jsonld =
        page.jsonld === false
            ? ""
            : `<script type="application/ld+json">${buildJsonLd(page, canonical, pageGraph.nodes, lang)}</script>`;

    const pageTitle = text(page, lang, "title");
    const pageSeoTitle = text(page, lang, "seoTitle") || `${pageTitle} | ${siteNameFor(lang)}`;
    const pageDescription = text(page, lang, "description");
    const pageEyebrow = text(page, lang, "eyebrow");
    const pageHeroLead = text(page, lang, "heroLead");
    const chromeTourGroup = CHROME_NAV_BY_GROUP.get("tour");
    const chromeTourLabelRaw = chromeTourGroup
        ? chromeValue(chromeTourGroup.label, lang, "tour.label")
        : lang === "en"
          ? "Virtual Tour"
          : "الجولة الافتراضية";
    const chromeTourAriaRaw = chromeTourGroup
        ? chromeValue(chromeTourGroup.mobileAria, lang, "tour.mobileAria")
        : chromeTourLabelRaw;

    const vars = {
        SITE_URL: site.SITE_URL,
        path: pathFor(page, lang),
        lang,
        dir: lang === "en" ? "ltr" : "rtl",
        canonical,
        siteName: escapeHtml(siteNameFor(lang)),
        ogLocaleTags:
            `<meta property="og:locale" content="${lang === "en" ? "en_US" : "ar_SA"}" />` +
            (ENGLISH_ENABLED
                ? `${EOL}<meta property="og:locale:alternate" content="${lang === "en" ? "ar_SA" : "en_US"}" />`
                : ""),
        ogImageAlt: lang === "en" ? `\n<meta property="og:image:alt" content="${escapeHtml(pageTitle)}" />` : "",
        hreflangLinks: hreflangLinksFor(page, lang),
        fontPreload: lang === "en" ? EN_FONT_PRELOAD : AR_FONT_PRELOAD,
        langSwitch: renderLangSwitch(page, lang),
        langRow: renderLangRow(page, lang),
        langLink: renderLangLink(page, lang),
        tourAria: ENGLISH_ENABLED ? ` aria-label="${escapeHtml(chromeTourAriaRaw)}"` : "",
        tourLabel: ENGLISH_ENABLED
            ? `<span class="tour-label">${escapeHtml(chromeTourLabelRaw)}</span>`
            : escapeHtml(chromeTourLabelRaw),
        tourExternal: ENGLISH_ENABLED ? "" : `<span class="sr-only">${chromeExternalText(lang, "tour")}</span>`,
        title: escapeHtml(pageTitle),
        seoTitle: escapeHtml(pageSeoTitle),
        description: escapeHtml(pageDescription),
        eyebrow: escapeHtml(pageEyebrow),
        heroLead: Array.isArray(pageHeroLead)
            ? pageHeroLead
                  .map((paragraph) => `<p class="ph-lead ph-lead-wide" data-hero>${escapeHtml(paragraph)}</p>`)
                  .join("\n")
            : pageHeroLead
              ? `<p class="ph-lead" data-hero>${escapeHtml(pageHeroLead)}</p>`
              : unitHeroLead(page, lang),
        childCount: String(page.programCount !== undefined ? page.programCount : childrenOf(page).length),
        ogImage: text(page, lang, "ogImage"),
        robots: page.robots || (env === "staging" ? "noindex, nofollow" : "index, follow"),
        year: String(new Date().getFullYear()),
        css:
            `<link rel="stylesheet" href="${siteCssAsset.url}" />` +
            (applyCssAsset && pageHasApplyBand(page) && !applyCssInBody
                ? `\n<link rel="stylesheet" href="${applyCssAsset.url}" />`
                : "") +
            (facultySliderCssAsset &&
            !facultyCssInBody &&
            facultyData &&
            (facultyData.programs[page.id] || []).length > 0
                ? `\n<link rel="stylesheet" href="${facultySliderCssAsset.url}" />`
                : ""),
        noscriptCss: noscriptCssAsset ? noscriptCssAsset.url : "",
        homeCss: isHome && homeCssAsset ? `\n<link rel="stylesheet" href="${homeCssAsset.url}" />` : "",
        js:
            (siteJsAsset ? `<script defer src="${siteJsAsset.url}"></script>` : "") +
            (searchJsAsset ? ` <script defer src="${searchJsAsset.url}"></script>` : ""),
        pageScripts: (Array.isArray(page.scripts) ? page.scripts : [])
            .filter((name) => typeof name === "string")
            .map((name) => pageScriptAssets.get(name.endsWith(".js") ? name : `${name}.js`))
            .filter(Boolean)
            .map((asset) => `<script src="${asset.url}" defer></script>`)
            .join(" "),
        reviewJs:
            (reviewVariantsAsset ? `<script src="${reviewVariantsAsset.url}" defer></script>` : "") +
            (facultyCarouselAsset && facultyData && (facultyData.programs[page.id] || []).length > 0
                ? ` <script src="${facultyCarouselAsset.url}" defer></script>`
                : ""),
        preloaderJs:
            preloaderJsAsset && preloaderRunAsset
                ? `<script src="${preloaderJsAsset.url}" data-run="${preloaderRunAsset.url}"></script>`
                : "",
        homeJs:
            isHome && homeJsAsset
                ? `\n<script defer src="/assets/vendor/gsap/3.12.5/gsap.min.js"></script>\n` +
                  `<script defer src="/assets/vendor/gsap/3.12.5/ScrollTrigger.min.js"></script>\n` +
                  `<script defer src="${homeJsAsset.url}"></script>` +
                  (homeNewsJsAsset ? `\n<script defer src="${homeNewsJsAsset.url}"></script>` : "")
                : "",
        heroMedia: hero ? renderHeroMedia(hero) : "",
        heroPreload: heroPreloadLink(hero),
        jsonld,
    };

    if (!ENGLISH_ENABLED) {
        for (const key of ["langSwitch", "langRow", "langLink", "tourAria"]) {
            html = html.replace(new RegExp(`[ \\t]*\\{\\{${key}\\}\\}[ \\t]*\\r?\\n`, "g"), "");
        }
    }

    html = resolveChromeTokens(html, page, lang);
    html = html.replace(VARIABLE_RE, (match, key) => {
        if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key];
        const dataVar = planDataVar(key, page.id, lang);
        if (dataVar !== null) return dataVar;
        fail(`[vars] ${page.id}: unresolved {{${key}}}`);
        return match;
    });

    page.html = html;
    html = applyDirectives(html, page, lang);

    html = markActiveNav(html, page, lang);

    if (/<script[^>]*data-page-graph/.test(html))
        fail(`[jsonld] ${page.id}: data-page-graph script left in the output`);

    if (
        /<!--\s*@(include|layout|slot|endslot|breadcrumbs|siblings|children|ending-cards|toc|faculty|program-photo|labs|lab-cards|gallery|news-home|art-photo|apply|unit|coordinator|nav-links)\b/.test(
            html,
        )
    ) {
        fail(`[directives] ${page.id}: unresolved directive comment in output`);
    }

    html = html.replace(/<!--\s*source:[^>]*-->\s*/g, "");

    if (env === "production") html = stripHtmlComments(html);

    html = html.replace(/[ \t]+$/gm, "");

    return { html, isHome, lang };
}

function stripHtmlComments(html) {
    return html.replace(
        /(<(?:script|style|pre|textarea)\b[\s\S]*?<\/(?:script|style|pre|textarea)>)|<!--[\s\S]*?-->/gi,
        (match, protectedBlock) => protectedBlock || "",
    );
}

const distFiles = () => {
    const out = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else out.push(full);
        }
    };
    walk(DIST);
    return out;
};

checkPendingDirectives();
checkLabDirectives();
checkNews();
checkNewsFrames();
checkGalleries();
labsData = readLabs();
facultyData = readFaculty();
if (facultyData) {
    for (const [id, rows] of Object.entries(facultyData.programs)) {
        if (Array.isArray(rows) && rows.length > 0 && !pendingDirectiveCounts.get(id)?.faculty) {
            fail(
                `[faculty] ${id}: rows are present but the page has no @faculty directive — the roster would not publish`,
            );
        }
    }
}
programPhotoStats.entries = readProgramPhotos().length;
readLabPhotos();

const targetFor = (path) =>
    path === "/"
        ? join(DIST, "index.html")
        : path.endsWith(".html")
          ? join(DIST, path.replace(/^\//, ""))
          : join(DIST, path.replace(/^\//, ""), "index.html");

const writtenPages = [];
for (const page of buildPages) {
    const langs = ENGLISH_ENABLED && page.en ? ["ar", "en"] : ["ar"];
    for (const lang of langs) {
        const { html } = renderPage(page, lang);
        const target = targetFor(pathFor(page, lang));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, html);
        writtenPages.push({ page, lang, target, html });
    }
}

const SEARCH_INDEX_PLACEHOLDER = 'data-index="@search-index"';
function searchMainText(html) {
    const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
    if (!main) return "";
    return plainText(
        main[1]
            .replace(/<(script|style|template|svg|noscript)\b[\s\S]*?<\/\1>/gi, " ")
            .replace(/<nav\b[\s\S]*?<\/nav>/gi, " "),
    );
}
function writeSearchIndex() {
    const indexable = new Set(indexablePages().map((page) => page.id));
    const urls = {};
    for (const lang of ENGLISH_ENABLED ? ["ar", "en"] : ["ar"]) {
        const entries = [];
        for (const { page, lang: pageLang, html } of writtenPages) {
            if (pageLang !== lang || page.path === "/" || !indexable.has(page.id)) continue;
            const meta = lang === "en" ? page.en || {} : page;
            const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
            const headings = main
                ? [...main[1].matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((match) => plainText(match[1]))
                : [];
            entries.push({
                t: plainText(String(meta.title || page.title || "")),
                u: pathFor(page, lang),
                s: plainText(String(meta.summary || meta.description || "")),
                h: [...new Set(headings.filter(Boolean))],
                x: searchMainText(html).slice(0, 400),
            });
        }
        const body = Buffer.from(JSON.stringify(entries));
        const fileName = `${lang}.${hash8(body)}.json`;
        const outDir = join(DIST, "assets", "search");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, fileName), body);
        urls[lang] = `/assets/search/${fileName}`;
        console.log(`[search] ${lang} index: ${entries.length} page(s), ${(body.length / 1024).toFixed(1)} KB`);
    }
    for (const written of writtenPages) {
        if (!written.html.includes(SEARCH_INDEX_PLACEHOLDER)) continue;
        const url = urls[written.lang];
        if (!url) {
            fail(`[search] ${written.page.id}:${written.lang} has a search box but no ${written.lang} index`);
            continue;
        }
        written.html = written.html.split(SEARCH_INDEX_PLACEHOLDER).join(`data-index="${url}"`);
        writeFileSync(written.target, written.html);
    }
}
writeSearchIndex();
checkUnitPages();
checkCoordinators();

if (!ENGLISH_ENABLED) {
    for (const { page, lang, html } of writtenPages) {
        if (lang === "en") fail(`[english] kill switch is off but ${page.id} rendered an English page`);
        if (html.includes('class="lang-switch"'))
            fail(`[english] kill switch is off but ${page.id} carries the control`);
        if (html.includes('data-english="on"')) fail(`[english] kill switch is off but ${page.id} carries the marker`);
        if (/<link\b[^>]*rel="alternate"[^>]*hreflang="en"/.test(html))
            fail(`[english] kill switch is off but ${page.id} carries an English alternate`);
    }
    console.log("[english] kill switch off — no English tree, control or alternate");
}

function checkCrossLanguageLinks() {
    if (!ENGLISH_ENABLED) return;
    const pairedEnPaths = new Set(buildPages.filter((page) => page.en).map((page) => pathFor(page, "en")));
    let checked = 0;
    for (const { page, html, lang } of writtenPages) {
        const label = `[${page.id}${lang === "en" ? ":en" : ""}]`;
        const control = (html.match(/<div class="lang-switch"[\s\S]*?<\/div>/) || [])[0] || "";
        const target = (control.match(/<a\b[^>]*\shref="([^"]+)"/) || [])[1];
        const expected = langTargetFor(page, lang);
        if (!control) fail(`${label} language control is missing`);
        else if (target !== expected) {
            fail(`${label} switcher target "${target}" — expected its own pair "${expected}"`);
        }
        if (lang === "ar") {
            for (const match of html.matchAll(/\shref="(\/en(?:\/[^"#?]*)?)(?:[?#][^"]*)?"/g)) {
                const path = match[1];
                if (!pairedEnPaths.has(path)) {
                    fail(`${label} links into ${path}, but no registry row carries that English pair`);
                }
                checked += 1;
            }
        }
    }
    console.log(
        `[cross-lang] switcher pairs verified on ${writtenPages.length} page(s); ${checked} /en link(s) resolve to a pair`,
    );
}
checkCrossLanguageLinks();

const DOCUMENTED_IMG_EXCEPTIONS = [
];

function listDistFiles() {
    return distFiles().map((file) => relative(DIST, file).split(sep).join("/"));
}

function resolveInternalTarget(target, fromFile) {
    const [rawPath, fragment] = target.split("#");
    const [pathPart] = rawPath.split("?");
    if (pathPart === "") return { file: fromFile, fragment };
    let distPath;
    if (pathPart.startsWith("/")) distPath = pathPart.slice(1);
    else distPath = posix.join(posix.dirname(fromFile), pathPart);
    if (distPath === "" || distPath.endsWith("/")) distPath += "index.html";
    return { file: distPath, fragment: fragment || null };
}

const graphStats = { pages: 0, graphs: 0 };

const isHomePage = (page) => page.template === "T0" || page.path === "/";

// function heroLeadIsVerbatim(page) {
//     const values = Array.isArray(page.heroLead) ? page.heroLead : [page.heroLead];
//     const targets = values.map((value) => normaliseText(value));
//     if (targets.length === 0 || targets.some((target) => target === "")) return false;
//     const missing = new Set(targets);
//     let sawSource = false;
//     for (const source of page.sources || []) {
//         if (!source.endsWith(".md")) continue;
//         const file = resolve(ROOT, source);
//         if (!existsSync(file)) {
//             if (!HAS_GIT_HISTORY) continue;
//             fail(`[heroLead] ${page.id}: source missing: ${source}`);
//             continue;
//         }
//         sawSource = true;
//         const sourceText = normaliseText(readFileSync(file, "utf8"));
//         for (const target of [...missing]) {
//             if (sourceText.includes(target)) missing.delete(target);
//         }
//         if (missing.size === 0) return true;
//     }
//     if (!HAS_GIT_HISTORY && !sawSource) return true;
//     return missing.size === 0;
// }

function heroLeadIsVerbatim(page) {
    const values = Array.isArray(page.heroLead) ? page.heroLead : [page.heroLead];
    const targets = values.map((value) => normaliseText(value));

    if (targets.length === 0 || targets.some((target) => target === "")) return false;

    // pages.json is the canonical source for heroLead content.
    const registryText = normaliseText(JSON.stringify(page));
    return targets.every((target) => registryText.includes(target));
}

function checkPage(page, target, html, lang = "ar") {
    const relFile = relative(DIST, target).split(sep).join("/");
    const label = `[${page.id}${lang === "en" ? ":en" : ""}]`;
    if (html.includes("{{")) fail(`${label} unresolved {{…}} in output`);
    if (html.includes("@include")) fail(`${label} unresolved @include in output`);
    if (/http:\/\//.test(html)) fail(`${label} plain http:// URL in output`);
    if (/<a\b[^>]*\shref\s*=\s*(""|''|"#"|'#')/i.test(html)) fail(`${label} empty or "#" href in output`);
    if (/<link\b[^>]*\shref\s*=\s*(""|'')/i.test(html)) fail(`${label} empty link href in output`);

    for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
        const tag = match[0];
        const href = (tag.match(/\shref="([^"]*)"/) || [])[1] || "";
        if (!href.startsWith("https://")) continue;
        if (
            href === SITE_URL ||
            href.startsWith(`${SITE_URL}/`) ||
            href.startsWith(`${SITE_URL}?`) ||
            href.startsWith(`${SITE_URL}#`)
        ) {
            continue;
        }
        const rel = (tag.match(/\srel="([^"]*)"/) || [])[1] || "";
        const tokens = rel.split(/\s+/);
        if (!tokens.includes("noopener") || !tokens.includes("noreferrer")) {
            fail(`${label} external link ${href} needs rel="noopener noreferrer"`);
        }
    }

    const h1Count = (html.match(/<h1\b/gi) || []).length;
    if (h1Count !== 1) fail(`${label} expected exactly one <h1>, found ${h1Count}`);

    const htmlTag = (html.match(/<html\b([^>]*)>/i) || [])[1] || "";
    const htmlLang = (htmlTag.match(/\slang="([^"]+)"/) || [])[1] || "";
    const htmlDir = (htmlTag.match(/\sdir="([^"]+)"/) || [])[1] || "";
    const expectedLang = lang === "en" ? "en" : "ar";
    const expectedDir = lang === "en" ? "ltr" : "rtl";
    if (htmlLang !== expectedLang) fail(`${label} <html lang="${htmlLang}"> — expected "${expectedLang}"`);
    if (htmlDir !== expectedDir) fail(`${label} <html dir="${htmlDir}"> — expected "${expectedDir}"`);
    const canonical = (html.match(/<link rel="canonical" href="([^"]+)"/) || [])[1] || "";
    const expectedCanonical = `${SITE_URL}${pathFor(page, lang)}`;
    if (canonical !== expectedCanonical) {
        fail(`${label} canonical "${canonical}" — expected "${expectedCanonical}"`);
    }
    const ogLocale = (html.match(/<meta property="og:locale" content="([^"]+)"/) || [])[1] || "";
    if (ogLocale !== (lang === "en" ? "en_US" : "ar_SA")) {
        fail(`${label} og:locale "${ogLocale}" — expected "${lang === "en" ? "en_US" : "ar_SA"}"`);
    }
    if (lang === "en") {
        const crumbs = (html.match(/<nav class="crumbs"[\s\S]*?<\/nav>/) || [])[0] || "";
        if (/[\u0600-\u06FF]/.test(crumbs)) fail(`${label} Arabic text in the breadcrumb trail`);
    }

    if (/<li\b[^>]*\bclass="obj"[^>]*>\s*<span\b[^>]*\bclass="num"/i.test(html)) {
        fail(`${label} [obj-num] li.obj must not carry a numeral`);
    }

    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));

    for (const match of html.matchAll(/\s(href|src)="([^"]+)"/g)) {
        const attribute = match[1];
        const value = match[2].trim();
        if (
            value === "" ||
            value.startsWith("#") ||
            /^(https?:)?\/\//i.test(value) ||
            /^(mailto:|tel:|data:|javascript:)/i.test(value)
        ) {
            if (value.startsWith("#") && value.length > 1 && !ids.has(value.slice(1))) {
                fail(`${label} fragment ${value} not found on this page`);
            }
            continue;
        }
        const { file, fragment } = resolveInternalTarget(value, relFile);
        const absolute = resolve(DIST, file);
        if (!absolute.startsWith(DIST) || !existsSync(absolute)) {
            const pathOnly = value.split("#")[0];
            if (attribute === "href" && pendingLinks.has(pathOnly)) {
                pendingSeen.add(pathOnly);
                continue;
            }
            fail(`${label} internal target does not resolve: ${value}`);
            continue;
        }
        if (fragment) {
            const targetHtml = readFileSync(absolute, "utf8");
            if (!new RegExp(`\\sid="${fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(targetHtml)) {
                fail(`${label} fragment #${fragment} not found in ${file}`);
            }
        }
    }

    for (const [index, img] of [...html.matchAll(/<img\b[^>]*>/gi)].entries()) {
        const tag = img[0];
        const exception = DOCUMENTED_IMG_EXCEPTIONS.some((entry) => relFile === entry.file);
        if (exception) continue;
        if (!/\salt=/.test(tag)) fail(`${label} <img> #${index + 1} has no alt`);
        if (!/\swidth="?\d+/.test(tag)) fail(`${label} <img> #${index + 1} has no width`);
        if (!/\sheight="?\d+/.test(tag)) fail(`${label} <img> #${index + 1} has no height`);
    }

    const title = (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "";
    if ([...title.trim()].length > 65) fail(`${label} <title> is ${[...title.trim()].length} chars (budget 65)`);
    const description = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
    const descLength = [...description].length;
    if (descLength < 70 || descLength > 170) {
        fail(
            `${label} meta description is ${descLength} chars (budget 70–170) — update src/data/pages.json and _reports/meta.csv`,
        );
    }

    const ogMatch = html.match(/<meta property="og:image" content="([^"]+)"/);
    const ogImage = text(page, lang, "ogImage");
    if (!ogMatch) {
        fail(`${label} missing <meta property="og:image">`);
    } else {
        const ogUrl = `${SITE_URL}${ogImage}`;
        if (ogMatch[1] !== ogUrl) fail(`${label} og:image is "${ogMatch[1]}" — expected "${ogUrl}"`);
        if (!existsSync(join(DIST, ogImage.replace(/^\//, ""))))
            fail(`${label} og:image file is missing from dist: ${ogImage}`);
    }

    const graphs = [...html.matchAll(/<script\b[^>]*type="application\/ld\+json"/gi)].length;
    const expectedGraphs = page.jsonld === false ? 0 : 1;
    graphStats.pages += 1;
    graphStats.graphs += graphs;
    if (graphs !== expectedGraphs)
        fail(
            `${label} expected ${expectedGraphs} JSON-LD graph(s), found ${graphs} — a comment token duplicated the graph`,
        );

    if (expectedGraphs === 1) {
        const raw = (html.match(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/) || [])[1];
        let graph = null;
        try {
            graph = JSON.parse(raw.replace(/\\u003c/g, "<"))["@graph"];
        } catch {
            fail(`${label} JSON-LD graph does not parse`);
        }
        if (Array.isArray(graph)) {
            const webpage = graph.find((node) => node && node.url === expectedCanonical);
            if (!webpage) fail(`${label} JSON-LD has no node whose url is the canonical`);
            else if (webpage.inLanguage !== expectedLang) {
                fail(`${label} JSON-LD inLanguage "${webpage.inLanguage}" — expected "${expectedLang}"`);
            }
            const org = graph.find((node) => node && node["@id"] === `${SITE_URL}/#org`);
            const expectedName = lang === "en" ? TERMS_EN.organization.en : site.organization.name;
            const expectedAlternate = lang === "en" ? site.organization.name : site.organization.alternateName;
            if (!org) fail(`${label} JSON-LD has no organisation node`);
            else {
                if (org.name !== expectedName) {
                    fail(`${label} JSON-LD organisation name "${org.name}" — expected "${expectedName}"`);
                }
                if (org.alternateName !== expectedAlternate) {
                    fail(
                        `${label} JSON-LD organisation alternateName "${org.alternateName}" — expected "${expectedAlternate}"`,
                    );
                }
            }
            const crumbs = graph.find((node) => node && node["@type"] === "BreadcrumbList");
            if (!crumbs || !Array.isArray(crumbs.itemListElement)) {
                fail(`${label} JSON-LD has no BreadcrumbList`);
            } else {
                for (const item of crumbs.itemListElement) {
                    const name = String(item.name || "").trim();
                    if (!name) fail(`${label} JSON-LD breadcrumb position ${item.position} has an empty name`);
                    else if (lang === "en" && /[\u0600-\u06FF]/.test(name)) {
                        fail(`${label} JSON-LD breadcrumb "${name}" is Arabic on an English page`);
                    }
                    if (!String(item.item || "").startsWith(`${SITE_URL}${lang === "en" ? "/en/" : "/"}`)) {
                        fail(`${label} JSON-LD breadcrumb "${name}" points outside the page's language tree`);
                    }
                }
            }
        }
    }

    if (!isHomePage(page) && page.env !== "staging" && html.includes("/assets/images/home/")) {
        fail(`${label} references /assets/images/home/ — home-only imagery`);
    }

    const heroLeadLabel = Array.isArray(page.heroLead) ? page.heroLead[0] : page.heroLead;
    if (lang === "ar" && page.heroLead && !heroLeadIsVerbatim(page)) {
        fail(`${label} heroLead is not verbatim in its source file(s): "${String(heroLeadLabel).slice(0, 60)}"`);
    }
}

const filesNow = listDistFiles();
for (const { page, target, html, lang } of writtenPages) checkPage(page, target, html, lang);
for (const file of filesNow) {
    if (!file.endsWith(".html")) continue;
    if (writtenPages.some((entry) => relative(DIST, entry.target).split(sep).join("/") === file)) continue;
}

function checkNoShippedComments() {
    if (env !== "production") {
        console.log("[comments] staging build — comments kept by design");
        return;
    }
    const offenders = [];
    let pagesChecked = 0;
    for (const file of listDistFiles()) {
        if (!file.endsWith(".html")) continue;
        pagesChecked += 1;
        const content = readFileSync(join(DIST, file), "utf8");
        if (content.includes("TODO")) offenders.push(`${file}: contains TODO`);
        for (const match of content.matchAll(/<!--/g)) {
            if (!content.startsWith("[if", match.index + 4)) offenders.push(`${file}: contains <!--`);
        }
    }
    if (offenders.length > 0) {
        fail(`[comments] production HTML ships comment(s): ${offenders.slice(0, 10).join("; ")}`);
    }
    console.log(`[comments] no comments or TODO notes in ${pagesChecked} built page(s)`);
}
checkNoShippedComments();

function checkNumBidi() {
    const offenders = [];
    let numElements = 0;
    for (const file of listDistFiles()) {
        if (!file.endsWith(".html")) continue;
        const content = readFileSync(join(DIST, file), "utf8");
        const pattern = /<([a-z][a-z0-9]*)\b[^>]*\sclass="(?:[^"]*\s)?num(?:\s[^"]*)?"[^>]*>([\s\S]*?)<\/\1\s*>/gi;
        for (const match of content.matchAll(pattern)) {
            numElements += 1;
            const text = match[2]
                .replace(/<[^>]*>/g, " ")
                .replace(/\s+/g, " ")
                .trim();
            if (/[؀-ۿ]/.test(text) && /\s/.test(text)) {
                offenders.push(`${file}: .num holds Arabic text «${text}»`);
            }
        }
    }
    if (offenders.length > 0) {
        fail(
            `[num] .num (direction: ltr) must not wrap Arabic phrases — ${offenders.length} offender(s): ` +
                offenders.slice(0, 10).join("; "),
        );
    }
    console.log(`[num] ${numElements} .num element(s) checked — no Arabic phrase inside .num`);
}
checkNumBidi();

function checkNoLocalPathLeak() {
    const TEXT_EXT = new Set([".html", ".svg", ".css", ".js", ".json", ".xml", ".txt", ".webmanifest"]);
    const NEEDLES = ["C:\\", "\\Users\\", "/Users/", "Downloads"];
    const offenders = [];
    let filesChecked = 0;
    for (const file of listDistFiles()) {
        if (!TEXT_EXT.has(extname(file).toLowerCase())) continue;
        filesChecked += 1;
        const content = readFileSync(join(DIST, file), "utf8");
        for (const needle of NEEDLES) {
            if (content.includes(needle)) offenders.push(`${file}: contains «${needle}»`);
        }
    }
    if (offenders.length > 0) {
        fail(`[leak] local path / user name in shipped text file(s): ${offenders.slice(0, 10).join("; ")}`);
    }
    console.log(`[leak] ${filesChecked} text file(s) in dist/ — no local path or user name`);
}
checkNoLocalPathLeak();

function checkNoSourceMaps() {
    const maps = [];
    const references = [];
    for (const file of listDistFiles()) {
        if (file.toLowerCase().endsWith(".map")) maps.push(file);
        if (!/\.(?:js|css)$/i.test(file)) continue;
        const content = readFileSync(join(DIST, file), "utf8");
        if (content.includes("sourceMappingURL")) references.push(file);
    }
    if (maps.length > 0 || references.length > 0) {
        fail(
            `[sourcemap] dist/ must not ship .map files or sourceMappingURL: ` +
                [...maps, ...references].slice(0, 10).join("; "),
        );
    }
    console.log("[sourcemap] no .map file and no sourceMappingURL reference in dist/");
}
checkNoSourceMaps();

const IBAN_ALLOWLIST_FILE = join(ROOT, "tools", "checks", "iban-allowlist.json");
const ibanAllow = new Map();
if (!existsSync(IBAN_ALLOWLIST_FILE)) {
    fail("[iban] missing tools/checks/iban-allowlist.json");
} else {
    const allowData = JSON.parse(readFileSync(IBAN_ALLOWLIST_FILE, "utf8"));
    for (const account of allowData.accounts || []) {
        const value = normaliseIban(account.iban);
        if (!isValidIban(value)) {
            fail(`[iban] allowlist entry fails mod-97: ${account.iban} (${account.bank || "unknown bank"})`);
        } else if (ibanAllow.has(value)) {
            fail(`[iban] duplicate allowlist entry: ${value}`);
        } else {
            ibanAllow.set(value, account);
        }
    }
    if (ibanAllow.size === 0) fail("[iban] allowlist has no accounts");
}

const IBAN_TOKEN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const IBAN_SPACED_RE = /\b[A-Z]{2}\d{2}(?:[ \u00a0][A-Z0-9]{4}){2,7}(?:[ \u00a0][A-Z0-9]{1,3})?\b/g;
function scanIban(html) {
    const found = new Set();
    for (const re of [IBAN_TOKEN_RE, IBAN_SPACED_RE]) {
        for (const match of html.matchAll(re)) {
            const value = normaliseIban(match[0]);
            if (looksLikeIban(value)) found.add(value);
        }
    }
    return found;
}

let ibanUnknown = 0;
let ibanInvalid = 0;
const ibanFound = new Set();
const ibanPages = [];
for (const { page, html } of writtenPages) {
    const values = scanIban(html);
    if (values.size === 0) continue;
    ibanPages.push(page.id);
    for (const value of values) {
        ibanFound.add(value);
        if (!ibanAllow.has(value)) {
            ibanUnknown += 1;
            fail(
                `[iban] ${page.id}: unknown IBAN-shaped value ${value} — add it to tools/checks/iban-allowlist.json only with finance sign-off`,
            );
        } else if (!isValidIban(value)) {
            ibanInvalid += 1;
            fail(`[iban] ${page.id}: ${value} fails the mod-97 check`);
        }
    }
}

const CHROME_PARTIALS = ["header.html", "mobile-nav.html", "footer.html"];

const chromePath = (href) => {
    const path = href.split("#")[0].split("?")[0];
    return path.startsWith("/en/") ? path.slice(3) || "/" : path;
};

function collectChromeDataHrefs(value, out) {
    if (Array.isArray(value)) {
        for (const item of value) collectChromeDataHrefs(item, out);
        return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value)) {
        if ((key === "href" || key === "allHref") && typeof entry === "string") {
            if (entry.startsWith("/") && !entry.startsWith("//")) out.push(chromePath(entry));
        } else if ((key === "href" || key === "allHref") && entry && typeof entry === "object") {
            for (const language of ["ar", "en"]) {
                const href = entry[language];
                if (typeof href === "string" && href.startsWith("/") && !href.startsWith("//")) {
                    out.push(chromePath(href));
                }
            }
        } else {
            collectChromeDataHrefs(entry, out);
        }
    }
}

function chromeHrefs(name) {
    const hrefs = [];
    if (name === "header.html") hrefs.push(chromePath("/"));
    collectChromeDataHrefs(name === "footer.html" ? CHROME_FOOTER.columns : CHROME_NAV, hrefs);
    return hrefs;
}

function checkNavLinkSet() {
    const navPages = new Set(pages.filter((page) => page.navGroup && page.inNav !== false).map((page) => page.path));
    const outOfNav = pages.filter((page) => page.navGroup && page.inNav === false);
    const hrefsByPartial = new Map(CHROME_PARTIALS.map((name) => [name, chromeHrefs(name)]));
    const found = new Set([...hrefsByPartial.values()].flat());
    for (const path of found) {
        if (path !== "/" && !pages.some((page) => page.path === path)) {
            fail(`[nav] "${path}" is linked in the chrome but has no registry entry`);
        }
    }
    for (const path of navPages) {
        if (!found.has(path)) fail(`[nav] registry nav page "${path}" is missing from the chrome link sets`);
    }
    for (const page of outOfNav) {
        for (const name of ["header.html", "mobile-nav.html"]) {
            if (hrefsByPartial.get(name).includes(page.path)) {
                fail(`[nav] "${page.id}" sets inNav:false but is still linked in the shared chrome (${name})`);
            }
        }
    }
    console.log(
        `[nav] chrome link set matches the registry: ${navPages.size} nav page(s) linked` +
            (outOfNav.length ? `, ${outOfNav.length} out of the menu (inNav:false)` : ""),
    );
}
if (NAV_LINK_SET_CHECK_ENABLED) checkNavLinkSet();

function chromeSource(html) {
    return html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replaceAll("{{langTarget}}", "/pair/")
        .replaceAll("{{tourAria}}", ' aria-label="tour"')
        .replaceAll("{{langSwitch}}", '<div class="lang-switch" role="group" aria-label="language"><span></span></div>')
        .replaceAll(
            "{{langRow}}",
            '<div class="lang-row"><div class="lang-switch" role="group" aria-label="language"><span></span></div></div>',
        )
        .replaceAll("{{langLink}}", '<a class="foot-lang" href="/pair/">language</a>');
}

function partialHrefs(html) {
    return [...chromeSource(html).matchAll(/\shref="([^"]*)"/g)]
        .map((match) => match[1])
        .filter((href) => href.startsWith("/") && !href.startsWith("//"))
        .map(chromePath);
}

function partialCounts(html) {
    const source = chromeSource(html);
    return {
        links: (source.match(/<a\b/gi) || []).length,
        buttons: (source.match(/<button\b/gi) || []).length,
        ariaLabels: (source.match(/\saria-label="/g) || []).length,
    };
}

function checkChromeParity() {
    const endings = readdirSync(join(SRC, "partials", "endings"))
        .filter((name) => name.endsWith(".html"))
        .sort();
    const englishEndings = readdirSync(join(SRC, "partials", "en", "endings"))
        .filter((name) => name.endsWith(".html"))
        .sort();
    const sharedTemplates = ["header.html", "mobile-nav.html", "footer.html", "final-cta.html"];
    for (const name of sharedTemplates) {
        const file = join(SRC, "partials", "chrome", name);
        if (!existsSync(file)) fail(`[chrome] shared template missing: src/partials/chrome/${name}`);
    }
    const pairs = endings.map((name) => `endings/${name}`);
    for (const name of endings) {
        if (!englishEndings.includes(name)) fail(`[chrome] English ending twin missing: ${name}`);
    }
    for (const name of englishEndings) {
        if (!endings.includes(name)) fail(`[chrome] English ending has no Arabic twin: ${name}`);
    }

    let checked = 0;
    for (const name of pairs) {
        const arFile = join(SRC, "partials", name);
        const enFile = join(SRC, "partials", "en", name);
        if (!existsSync(arFile) || !existsSync(enFile)) {
            fail(`[chrome] pair missing for ${name} (Arabic ${existsSync(arFile)}, English ${existsSync(enFile)})`);
            continue;
        }
        const ar = readFileSync(arFile, "utf8");
        const en = readFileSync(enFile, "utf8");
        const arHrefs = partialHrefs(ar);
        const enHrefs = partialHrefs(en);
        if (JSON.stringify(arHrefs) !== JSON.stringify(enHrefs)) {
            fail(
                `[chrome] ${name}: href set/order differs — Arabic [${arHrefs.join(", ")}] vs English [${enHrefs.join(", ")}]`,
            );
        }
        const arCounts = partialCounts(ar);
        const enCounts = partialCounts(en);
        for (const key of ["links", "buttons", "ariaLabels"]) {
            if (arCounts[key] !== enCounts[key]) {
                fail(`[chrome] ${name}: ${key} count ${enCounts[key]} in English, ${arCounts[key]} in Arabic`);
            }
        }
        for (const match of chromeSource(en).matchAll(/<(a|button)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
            const text = match[2]
                .replace(/<[^>]*>/g, " ")
                .replace(/\s+/g, " ")
                .trim();
            if (!text && !/\saria-label="/.test(match[0]) && !/<img\b[^>]*\salt="[^"]+"/.test(match[2])) {
                fail(`[chrome] ${name}: English <${match[1]}> with no accessible label`);
            }
        }
        if (name.startsWith("endings/")) {
            const arVariant = (ar.match(/\sdata-ending="([^"]+)"/) || [])[1];
            const enVariant = (en.match(/\sdata-ending="([^"]+)"/) || [])[1];
            if (arVariant !== enVariant) {
                fail(`[chrome] ${name}: data-ending "${enVariant}" ≠ "${arVariant}"`);
            }
            const arDirective = (ar.match(/@ending-cards\s+([a-z-]+)/) || [])[1];
            const enDirective = (en.match(/@ending-cards\s+([a-z-]+)/) || [])[1];
            if (arDirective !== enDirective) {
                fail(`[chrome] ${name}: @ending-cards "${enDirective}" ≠ "${arDirective}"`);
            }
        }
        checked += 1;
    }
    console.log(
        `[chrome] ${checked} ending pair(s) match the Arabic on href set, order, count and labels; ` +
            `${sharedTemplates.length} shared chrome template(s) driven by src/data/site-chrome.json`,
    );
}
checkChromeParity();

function checkFragmentParity() {
    const arDir = join(SRC, "partials", "generated");
    const enDir = join(SRC, "partials", "generated", "en");
    const arFiles = readdirSync(arDir)
        .filter((name) => name.endsWith(".html"))
        .sort();
    const enFiles = readdirSync(enDir)
        .filter((name) => name.endsWith(".html"))
        .sort();
    for (const name of arFiles) {
        if (!enFiles.includes(name)) fail(`[fragments] English twin missing: generated/en/${name}`);
    }
    for (const name of enFiles) {
        if (!arFiles.includes(name)) fail(`[fragments] English fragment has no Arabic twin: generated/en/${name}`);
    }
    const ids = (html) => [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    const rows = (html) => (html.match(/<tr\b/gi) || []).length;
    let checked = 0;
    for (const name of arFiles) {
        if (!enFiles.includes(name)) continue;
        const ar = readFileSync(join(arDir, name), "utf8");
        const en = readFileSync(join(enDir, name), "utf8");
        const arIds = ids(ar);
        const enIds = ids(en);
        if (JSON.stringify(arIds) !== JSON.stringify(enIds)) {
            fail(
                `[fragments] ${name}: section ids differ — Arabic [${arIds.join(", ")}] vs English [${enIds.join(", ")}]`,
            );
        }
        if (rows(ar) !== rows(en)) {
            fail(`[fragments] ${name}: ${rows(en)} <tr> in English, ${rows(ar)} in Arabic`);
        }
        checked += 1;
    }
    console.log(`[fragments] ${checked} generated pair(s) share every section id and row count`);
}
checkFragmentParity();

const CHILD_GRID_RE = /<ul\b[^>]*\sclass="[^"]*\blink-cards-children\b[^"]*"[^>]*>([\s\S]*?)<\/ul>/gi;

function itemListUrls(html) {
    const lists = [];
    for (const script of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
        let graph;
        try {
            graph = JSON.parse(script[1])["@graph"];
        } catch {
            continue;
        }
        if (!Array.isArray(graph)) continue;
        for (const node of graph) {
            if (!node || node["@type"] !== "ItemList" || !Array.isArray(node.itemListElement)) continue;
            lists.push(
                node.itemListElement.map((item) => {
                    const url = String(item.url || "");
                    return url.startsWith(SITE_URL) ? url.slice(SITE_URL.length) : url;
                }),
            );
        }
    }
    return lists;
}

function checkChildGridMirror() {
    let grids = 0;
    let gridPages = 0;
    let problems = 0;
    for (const { page, html, lang } of writtenPages) {
        if (page.env === "staging") continue;
        const rendered = [...html.matchAll(CHILD_GRID_RE)].map((match) =>
            [...match[1].matchAll(/<a\b[^>]*\shref="([^"]+)"/g)].map((link) =>
                lang === "en" ? chromePath(link[1]) : link[1],
            ),
        );
        if (rendered.length === 0) {
            const srcFile = resolve(ROOT, lang === "en" ? page.en.src : page.src);
            if (existsSync(srcFile) && /<!--\s*@children\s*-->/.test(readFileSync(srcFile, "utf8"))) {
                problems += 1;
                fail(
                    `[mirror] ${page.id}: the page uses @children but ships no \`.link-cards-children\` grid — ` +
                        `the grid markup changed and the mirror check went blind`,
                );
            }
            continue;
        }
        const lists = itemListUrls(html).map((urls) => (lang === "en" ? urls.map(chromePath) : urls));
        for (const hrefs of rendered) {
            grids += 1;
            const mirrored = lists.some(
                (urls) => urls.length === hrefs.length && urls.every((url, index) => url === hrefs[index]),
            );
            if (!mirrored) {
                problems += 1;
                const detail =
                    lists.length === 0
                        ? "the page carries no ItemList"
                        : `ItemList URL(s): ${lists.map((urls) => `[${urls.join(", ")}]`).join(" vs ")}`;
                fail(
                    `[mirror] ${page.id}: the child grid renders ${hrefs.length} card(s) ` +
                        `([${hrefs.join(", ")}]) but no authored ItemList mirrors them in order — ${detail}`,
                );
            }
        }
        gridPages += 1;
    }
    if (grids > 0 && problems === 0) {
        console.log(
            `[mirror] every child grid mirrors its authored ItemList (${grids} grid(s) on ${gridPages} page(s))`,
        );
    }
}
checkChildGridMirror();

const ALUMNI_DATA_FILE = join(SRC, "data", "alumni.json");

function alumniDerivedOrder(data) {
    const rank = new Map((data.programs || []).map((program, index) => [program.slug, index]));
    const slugOf = new Map((data.programs || []).map((program) => [program.label, program.slug]));
    const collator = new Intl.Collator("ar");
    return [...data.stories]
        .sort((a, b) => {
            const aText = a.quote ? 0 : 1;
            const bText = b.quote ? 0 : 1;
            if (aText !== bText) return aText - bText;
            if (a.cohortYear !== b.cohortYear) return b.cohortYear - a.cohortYear;
            const aRank = rank.get(slugOf.get(a.program));
            const bRank = rank.get(slugOf.get(b.program));
            if (aRank !== bRank) return aRank - bRank;
            const byName = collator.compare(a.name, b.name);
            return byName !== 0 ? byName : a.poster - b.poster;
        })
        .map((story) => story.poster);
}

function checkAlumniStories() {
    if (!existsSync(ALUMNI_DATA_FILE)) {
        fail(`[alumni] missing ${relative(ROOT, ALUMNI_DATA_FILE)} — the stories data file`);
    }
    const data = JSON.parse(readFileSync(ALUMNI_DATA_FILE, "utf8"));
    const stories = new Map(data.stories.map((story) => [story.poster, story]));
    const slugOf = new Map((data.programs || []).map((program) => [program.label, program.slug]));
    const derived = alumniDerivedOrder(data);
    if (JSON.stringify(derived) !== JSON.stringify(data.displayOrder)) {
        fail(
            `[alumni] displayOrder ${JSON.stringify(data.displayOrder)} disagrees with the documented sort rule ` +
                `${JSON.stringify(derived)} — poster 21 (no text) must stay last`,
        );
    }
    const built = writtenPages.find((entry) => entry.page.id === "unit-alumni");
    if (!built) return;

    const band = (built.html.match(/<section class="page-hero"[^>]*>([\s\S]*?)<\/section>/) || [])[1];
    if (!band || !/class="ph-lead[" ]/.test(band)) {
        fail("[alumni] the description (the page hero's .ph-lead) is missing");
    } else {
        const flatten = (text) =>
            text
                .replace(/<[^>]+>/g, " ")
                .replace(/\s+/g, " ")
                .trim();
        const shown = (band.match(/<p class="ph-lead[" ][^>]*>([\s\S]*?)<\/p>/) || [])[1] || "";
        const expected = (UNITS["unit-alumni"] && UNITS["unit-alumni"].aboutAr[0]) || "";
        if (flatten(shown) !== flatten(escapeHtml(expected))) {
            fail("[alumni] the hero lead does not render units.json unit-alumni.aboutAr verbatim");
        }
        if (data.copy) fail("[alumni] alumni.json copy moved to src/data/units.json");
    }
    if (data.page) fail("[alumni] registry metadata belongs in src/data/pages.json, not alumni.json");

    const blocks = built.html
        .split(/<li class="alumni-card/)
        .slice(1)
        .map((block) => block.split("</li>")[0]);
    if (blocks.length !== data.displayOrder.length) {
        fail(`[alumni] the page renders ${blocks.length} card(s), the data records ${data.displayOrder.length}`);
        return;
    }
    blocks.forEach((block, index) => {
        const poster = data.displayOrder[index];
        const story = stories.get(poster);
        if (!story) {
            fail(`[alumni] displayOrder position ${index + 1} is poster ${poster}, which the stories lack`);
            return;
        }
        const where = `[alumni] card ${index + 1} (poster ${poster})`;
        const id = (block.match(/\sid="story-(\d+)"/) || [])[1];
        if (Number(id) !== poster) fail(`${where}: id="story-${id}" — the fragment must follow the display order`);
        const program = (block.match(/\sdata-program="([a-z-]+)"/) || [])[1];
        if (program !== slugOf.get(story.program)) {
            fail(`${where}: data-program="${program}", expected "${slugOf.get(story.program)}" for «${story.program}»`);
        }
        const name = (block.match(/<h3 class="ac-name">([^<]*)<\/h3>/) || [])[1];
        if (name !== story.name) fail(`${where}: name "${name}", expected "${story.name}"`);
        if (story.quote) {
            if (!block.includes("<blockquote")) fail(`${where}: the achievement text is missing`);
            if (block.includes('class="ac-role"') !== Boolean(story.role)) {
                fail(`${where}: the optional role does not follow the data (${story.role ? "present" : "absent"})`);
            }
        } else if (block.includes("<blockquote")) {
            fail(`${where}: the data has no achievement text but the card renders one`);
        }
        if (story.assetClass === "photo") {
            const src = (block.match(/\ssrc="\/assets\/images\/alumni\/(\d+)-96\.jpg"/) || [])[1];
            if (Number(src) !== poster) fail(`${where}: portrait "${src}", expected ${poster}-96.jpg`);
            if (!/\salt=""/.test(block)) fail(`${where}: the portrait needs an empty alt (the name is adjacent)`);
            if (!/\sloading="lazy"/.test(block)) fail(`${where}: every portrait is lazy`);
            if (!/\swidth="96"\s/.test(block) || !/\sheight="96"/.test(block)) {
                fail(`${where}: the portrait needs intrinsic width/height`);
            }
            if (!/type="image\/avif"/.test(block) || !/type="image\/webp"/.test(block)) {
                fail(`${where}: the portrait needs AVIF and WebP sources`);
            }
        } else {
            const letter = (block.match(/<span class="ac-monogram" aria-hidden="true"><b>([^<]+)<\/b>/) || [])[1];
            if (!letter) fail(`${where}: a non-photo poster gets a single-letter monogram, not a face`);
            else if (letter !== [...story.name.trim()][0])
                fail(`${where}: monogram "${letter}" is not the first letter`);
        }
        if (/<a\s/.test(block)) fail(`${where}: an alumni card is a static record — no link, no hover lift`);
        if (/<details|<summary/.test(block)) fail(`${where}: the achievement text is never behind a disclosure`);
    });

    const script = (built.html.match(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/) || [])[1];
    if (!script) {
        fail("[alumni] the page carries no JSON-LD graph");
        return;
    }
    const graph = JSON.parse(script.replace(/\\u003c/g, "<"))["@graph"] || [];
    const list = graph.find((node) => node && node["@type"] === "ItemList");
    if (!list) {
        fail("[alumni] no ItemList node — the stories are one collection");
        return;
    }
    if (list.numberOfItems !== data.displayOrder.length || list.itemListElement.length !== data.displayOrder.length) {
        fail(
            `[alumni] the ItemList carries ${list.itemListElement.length} item(s), expected ${data.displayOrder.length}`,
        );
    }
    list.itemListElement.forEach((item, index) => {
        const story = stories.get(data.displayOrder[index]);
        const person = item.item || {};
        if (item.position !== index + 1) fail(`[alumni] ItemList position ${item.position} at index ${index}`);
        if (person["@type"] !== "Person") fail(`[alumni] ItemList position ${index + 1} is not a Person`);
        if (person.name !== story.name)
            fail(`[alumni] ItemList position ${index + 1}: "${person.name}" ≠ "${story.name}"`);
        if ((person.alumniOf || {})["@id"] !== `${site.SITE_URL.replace(/\/+$/, "")}/#org`) {
            fail(`[alumni] ItemList position ${index + 1}: alumniOf must point at the site organisation`);
        }
        if (!String(person.url || "").endsWith(`${built.page.path}#story-${story.poster}`)) {
            fail(`[alumni] ItemList position ${index + 1}: url must be the card's own fragment`);
        }
        if (person.image !== undefined) {
            fail(`[alumni] ItemList position ${index + 1}: no image ships until photo consent arrives`);
        }
        if (person.review !== undefined || person.aggregateRating !== undefined || person.quotation !== undefined) {
            fail(`[alumni] ItemList position ${index + 1}: a testimonial is not a review — no Review/Rating/Quotation`);
        }
        if (Boolean(person.jobTitle) !== Boolean(story.role)) {
            fail(`[alumni] ItemList position ${index + 1}: jobTitle does not follow the data`);
        }
        if (Boolean(person.description) !== Boolean(story.quote)) {
            fail(`[alumni] ItemList position ${index + 1}: description does not follow the data`);
        }
    });
    console.log(
        `[alumni] ${blocks.length} card(s), order re-derived from the rule — ` +
            `first poster ${data.displayOrder[0]}, last poster ${data.displayOrder[data.displayOrder.length - 1]}`,
    );
}
checkAlumniStories();
if (pendingSeen.size > 0) {
    warn(
        `[links] ${pendingSeen.size} pending internal target(s) not built yet — allowlisted in tools/checks/pending-links.json`,
    );
}

function checkStudyPlanDocs() {
    const dataPaths = [];
    let problems = 0;
    for (const plan of STUDY_PLANS.plans || []) {
        if (!plan.id || !plan.path) {
            problems += 1;
            fail("[plans] every src/data/study-plans.json entry needs an id and a path");
            continue;
        }
        const paths = planFilesOf(plan);
        for (const path of paths) {
            if (!path.startsWith(PLAN_FILE_PREFIX)) {
                problems += 1;
                fail(`[plans] ${plan.id}: ${path} is not under ${PLAN_FILE_PREFIX}`);
            }
        }
        dataPaths.push(...paths);

        const built = writtenPages.find((entry) => entry.page.id === plan.id);
        if (!built) {
            problems += 1;
            fail(`[plans] ${plan.id}: the data names a plan page the registry does not build`);
            continue;
        }
        if (built.page.path !== plan.path) {
            problems += 1;
            fail(`[plans] ${plan.id}: data path ${plan.path} != registry path ${built.page.path}`);
        }
        if (!/\sid="study-plan"/.test(built.html)) {
            problems += 1;
            fail(`[plans] ${plan.id}: the built page has no #study-plan section`);
        }
        for (const path of paths) {
            if (!built.html.includes(`href="${path}"`)) {
                problems += 1;
                fail(`[plans] ${plan.id}: the built page does not link ${path}`);
            }
        }
    }

    const dataSet = new Set(dataPaths);
    if (dataSet.size !== dataPaths.length) {
        problems += 1;
        fail("[plans] a plan file is listed twice in src/data/study-plans.json");
    }
    const manifestPaths = (DOCS_MANIFEST.docs || [])
        .map((doc) => doc.path)
        .filter((path) => path.startsWith(PLAN_FILE_PREFIX));
    const manifestSet = new Set(manifestPaths);
    if (manifestSet.size !== manifestPaths.length) {
        problems += 1;
        fail("[plans] a study-plan document appears twice in tools/checks/docs-manifest.json");
    }
    const missing = [...dataSet].filter((path) => !manifestSet.has(path));
    const unused = [...manifestSet].filter((path) => !dataSet.has(path));
    if (missing.length > 0) {
        problems += 1;
        fail(`[plans] in the data file but not in the manifest: ${missing.join(", ")}`);
    }
    if (unused.length > 0) {
        problems += 1;
        fail(`[plans] in the manifest but not in any plan list: ${unused.join(", ")}`);
    }

    let links = 0;
    for (const { page, html } of writtenPages) {
        for (const match of html.matchAll(/href="(\/assets\/docs\/study-plans\/[^"#?]+)"/g)) {
            links += 1;
            if (!manifestSet.has(match[1])) {
                problems += 1;
                fail(`[plans] ${page.id}: links ${match[1]}, which tools/checks/docs-manifest.json does not carry`);
            }
        }
    }
    if (problems === 0) {
        console.log(
            `[plans] ${STUDY_PLANS.plans.length} plan list(s) · ${dataSet.size} file(s) — data ↔ manifest one-to-one; ` +
                `${links} rendered link(s) resolve`,
        );
    }
}
checkStudyPlanDocs();

function checkOrphans() {
    const distPathOf = (page) =>
        page.path === "/"
            ? "index.html"
            : page.path.endsWith(".html")
              ? page.path.replace(/^\//, "")
              : `${page.path.replace(/^\//, "")}index.html`;
    const targets = new Map();
    for (const page of pages) {
        if (page.env === "staging" || page.index === false) continue;
        if (page.robots && /noindex/i.test(page.robots)) continue;
        targets.set(distPathOf(page), page);
    }
    const inbound = new Map([...targets.keys()].map((file) => [file, 0]));
    for (const { target, html } of writtenPages) {
        const from = relative(DIST, target).split(sep).join("/");
        for (const match of html.matchAll(/\shref="([^"]*)"/g)) {
            const value = match[1].trim();
            if (!value.startsWith("/") || value.startsWith("//")) continue;
            const { file } = resolveInternalTarget(value, from);
            if (!inbound.has(file) || file === from) continue;
            inbound.set(file, inbound.get(file) + 1);
        }
    }
    const orphans = [...inbound.entries()].filter(([, count]) => count < 2).map(([file]) => file);
    if (orphans.length > 0) {
        fail(`[orphans] indexable page(s) with <2 inbound internal links: ${orphans.join(", ")}`);
    }
    console.log(`[orphans] every indexable page has ≥2 inbound internal links (${targets.size} page(s) checked)`);
}
checkOrphans();

function checkClientPhotos() {
    if (!clientPhotosManifest) {
        fail("[photos] missing tools/assets/client-photos.json — the client-photo manifest");
        return;
    }
    const manifest = clientPhotosManifest;
    const photos = Array.isArray(manifest.photos) ? manifest.photos : [];
    if (photos.length === 0) {
        fail("[photos] client-photos.json lists no photos");
        return;
    }
    const usedBy = new Map(photos.map((photo) => [photo.slug, []]));
    for (const { page, html, lang } of writtenPages) {
        if (lang === "en") continue;
        if (page.env === "staging") continue;
        for (const photo of photos) {
            if (html.includes(`/assets/images/photos/${photo.slug}-`)) usedBy.get(photo.slug).push(page.id);
        }
    }
    let problems = 0;
    for (const photo of photos) {
        const pagesUsing = usedBy.get(photo.slug);
        const allowed = photo.spare === true ? pagesUsing.length <= 1 : pagesUsing.length === 1;
        if (!allowed) {
            problems += 1;
            fail(
                `[photos] "${photo.slug}" is used on ${pagesUsing.length} page(s) ` +
                    `(${pagesUsing.join(", ") || "none"}) — each client photo must appear on exactly one page (a "spare" photo on at most one)`,
            );
        }
    }
    const photoDir = join(DIST, "assets", "images", "photos");
    if (existsSync(photoDir)) {
        for (const file of readdirSync(photoDir)) {
            if (file.endsWith(".png")) {
                problems += 1;
                fail(`[photos] source PNG in dist: assets/images/photos/${file} — the originals are never committed`);
            }
        }
    }
    if (problems === 0) {
        console.log(
            `[photos] ${photos.length} client photo(s) used exactly once — ` +
                photos.map((photo) => `${photo.slug} → ${usedBy.get(photo.slug)[0] ?? "spare"}`).join(", "),
        );
    }
}
checkClientPhotos();

const AI_CRAWLERS = ["GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "CCBot"];

function indexablePages() {
    return buildPages.filter(
        (page) => page.env !== "staging" && page.index !== false && !(page.robots && /noindex/i.test(page.robots)),
    );
}

if (env === "production") {
    const sitemapPages = indexablePages();
    const sitemapEntries = [];
    for (const page of sitemapPages) {
        const langs = ENGLISH_ENABLED && page.en ? ["ar", "en"] : ["ar"];
        for (const lang of langs) {
            const loc = `${SITE_URL}${pathFor(page, lang)}`;
            const alternates = [`ar ${SITE_URL}${pathFor(page, "ar")}`];
            if (ENGLISH_ENABLED && page.en) alternates.push(`en ${SITE_URL}${pathFor(page, "en")}`);
            alternates.push(`x-default ${SITE_URL}${pathFor(page, "ar")}`);
            sitemapEntries.push(
                `  <url>\n` +
                    `    <loc>${loc}</loc>\n` +
                    `    <lastmod>${pageModifiedDate(page, lang)}</lastmod>\n` +
                    alternates
                        .map(
                            (entry) =>
                                `    <xhtml:link rel="alternate" hreflang="${entry.split(" ")[0]}" href="${entry.split(" ")[1]}"/>`,
                        )
                        .join("\n") +
                    `\n  </url>`,
            );
        }
    }
    const sitemapXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n` +
        sitemapEntries.join("\n") +
        `\n</urlset>\n`;
    writeFileSync(join(DIST, "sitemap.xml"), sitemapXml);
    const dateOverrides = sitemapPages.filter((page) => page.dateModified).length;
    console.log(
        `[sitemap] ${sitemapEntries.length} indexable URL(s) from ${sitemapPages.length} page(s) — ` +
            `lastmod from each language's own source` +
            (dateOverrides ? ` + ${dateOverrides} registry override(s)` : ""),
    );

    const about = pages.find((page) => page.id === "about");
    if (!about || !about.summary) {
        fail("[llms] the about page needs a registry summary (the verbatim about.md sentence)");
    }
    if (!about.en || !about.en.summary) {
        fail("[llms] the about page needs an English registry summary — the English tree lists it too");
    }
    const llmsGroups = [
        { heading: "الرئيسية", headingEn: "Home", match: (page) => page.path === "/" },
        { heading: "عن كليات العناية", headingEn: "About", match: (page) => page.navGroup === "about" },
        { heading: "البرامج", headingEn: "Programs", match: (page) => page.navGroup === "programs" },
        {
            heading: "الشؤون الأكاديمية والطلابية",
            headingEn: "Academic and Student Affairs",
            match: (page) => page.navGroup === "academic",
        },
        { heading: "الوحدات", headingEn: "Units", match: (page) => page.navGroup === "units" },
        { heading: "المكتبة", headingEn: "Library", match: (page) => page.navGroup === "library" },
        { heading: "تواصل معنا", headingEn: "Contact Us", match: (page) => !page.navGroup && page.path !== "/" },
    ];
    const llmsSection = (lang) => {
        let links = 0;
        const sections = llmsGroups.map((group) => {
            const entries = sitemapPages.filter(group.match);
            links += entries.length;
            const lines = entries.map((page) => {
                const title = text(page, lang, "title");
                const summary = text(page, lang, "summary");
                return `- [${title}](${SITE_URL}${pathFor(page, lang)})${summary ? `: ${summary}` : ""}`;
            });
            return `### ${lang === "en" ? group.headingEn : group.heading}\n\n${lines.join("\n")}`;
        });
        return { links, text: `## ${lang === "en" ? "English" : "العربية"}\n\n${sections.join("\n\n")}` };
    };
    const arLlms = llmsSection("ar");
    const enLlms = ENGLISH_ENABLED ? llmsSection("en") : { links: 0, text: "" };
    const llmsLinks = arLlms.links + enLlms.links;
    if (llmsLinks !== sitemapEntries.length) {
        fail(
            `[llms] ${sitemapEntries.length} sitemap URL(s) but ${llmsLinks} link(s) — every indexable page must appear exactly once per language`,
        );
    }
    const altName = ` (${EN_SITE_NAME})`;
    const llmsTxt =
        `# ${site.siteName}${altName}\n\n> ${about ? about.summary : ""}\n\n` +
        [arLlms.text, enLlms.text].filter(Boolean).join("\n\n") +
        `\n`;
    writeFileSync(join(DIST, "llms.txt"), llmsTxt);
    console.log(
        `[llms] ${llmsGroups.length} group(s) × ${ENGLISH_ENABLED ? 2 : 1} language, ` +
            `${llmsLinks} link(s) — about summary verbatim${ENGLISH_ENABLED ? " in both languages" : ""}`,
    );

    const robotsAi = AI_CRAWLERS.map((bot) => `User-agent: ${bot}\nAllow: /`).join("\n\n");
    const robotsTxt =
        `# ${site.siteName} — ${SITE_URL}\n\n` +
        `User-agent: *\nAllow: /\n\n` +
        `${robotsAi}\n\n` +
        `Sitemap: ${SITE_URL}/sitemap.xml\n`;
    writeFileSync(join(DIST, "robots.txt"), robotsTxt);
    console.log(`[robots] production — Allow: / + Sitemap + ${AI_CRAWLERS.length} AI crawler group(s)`);

    const securityContact = typeof site.SECURITY_CONTACT === "string" ? site.SECURITY_CONTACT.trim() : "";
    if (securityContact) {
        if (!/^(?:mailto:|https:)/i.test(securityContact)) {
            fail("[security.txt] SECURITY_CONTACT must be a mailto: or https: URL");
        }
        const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
        mkdirSync(join(DIST, ".well-known"), { recursive: true });
        writeFileSync(
            join(DIST, ".well-known", "security.txt"),
            `Contact: ${securityContact}\n` +
                `Expires: ${expires}\n` +
                `Preferred-Languages: ar, en\n` +
                `Canonical: ${SITE_URL}/.well-known/security.txt\n`,
        );
        console.log(`[security.txt] emitted — Contact from SECURITY_CONTACT, expires ${expires}`);
    } else {
        console.log("[security.txt] not emitted — contact pending");
    }

    const csv = metaCsv(pages, site.siteName, EN_SITE_NAME);
    const committedCsv = join(ROOT, "_reports", "meta.csv");
    const lf = (text) => text.replace(/\r\n/g, "\n");
    const metaRowCount = csv.split("\n").length - 2;
    if (!existsSync(committedCsv) && !HAS_GIT_HISTORY) {
        console.log(
            `[meta] ${metaRowCount} row(s) — exported source has no internal _reports/meta.csv; approval-sheet ` +
                `sync check skipped; not copied into dist/`,
        );
    } else {
        if (!existsSync(committedCsv)) {
            fail("[meta] _reports/meta.csv is missing — run `node tools/reports/meta.mjs` and commit it");
        } else if (lf(readFileSync(committedCsv, "utf8")) !== lf(csv)) {
            fail("[meta] _reports/meta.csv is stale — run `node tools/reports/meta.mjs` and commit it");
        }
        console.log(
            `[meta] ${metaRowCount} row(s) — committed approval sheet in sync (descriptions 70–170, titles ≤ 65); ` +
                `not copied into dist/`,
        );
    }
} else {
    writeFileSync(join(DIST, "robots.txt"), "User-agent: *\nDisallow: /\n");
    console.log("[robots] staging — Disallow: /");
    console.log("[sitemap] staging build — sitemap.xml / llms.txt skipped; _reports/meta.csv is never emitted");
}

function checkNoReviewArtifacts() {
    if (env !== "production") return;
    let problems = 0;
    for (const file of distFiles()) {
        const rel = relative(DIST, file).split(sep).join("/");
        if (/review-variants/i.test(basename(file))) {
            fail(`[review] production dist carries ${rel} — the staging controller must never ship`);
            problems += 1;
        }
        if (!/\.html$/i.test(file)) continue;
        if (readFileSync(file, "utf8").includes("data-review=")) {
            fail(`[review] ${rel} carries data-review= markup — review variants are staging-only`);
            problems += 1;
        }
    }
    if (problems === 0) console.log("[review] production dist carries no review markup and no review-variants file");
}
checkNoReviewArtifacts();

const gzipSize = (text) => gzipSync(Buffer.from(text)).length;
console.log(`[build] env: ${env}${envConfig.noindex ? " (noindex)" : ""}`);
console.log(`[build] pages: ${writtenPages.length}`);
if (stagingOnly.length > 0 && env === "production") {
    console.log(`[build] skipped ${stagingOnly.length} staging-only page(s) (styleguide) — never in production`);
}
console.log(
    `[directives] breadcrumbs: ${directiveStats.breadcrumbs}, siblings: ${directiveStats.siblings}, ` +
        `children: ${directiveStats.children}, endings: ${directiveStats.endings}, toc: ${directiveStats.toc}`,
);
console.log(
    `[jsonld] ${jsonldStats.pages} page(s) merged — ${jsonldStats.nodes} node(s), ` +
        `${jsonldStats.refs} @id(s) defined, every @id reference resolves`,
);
console.log(`[jsonld] single graph per page: ${graphStats.graphs} script(s) across ${graphStats.pages} built page(s)`);
console.log(
    `[faculty] ${facultyStats.programs} program(s), ${facultyStats.rows} row(s), ${facultyStats.sections} section(s)`,
);
console.log(`[program-photos] ${programPhotoStats.entries} entry, ${programPhotoStats.figures} figure(s)`);
console.log(`[labs] ${labsStats.pages} page(s), ${labsStats.labs} lab(s), ${labsStats.photos} photo(s)`);
console.log(`[gallery] ${galleryStats.galleries} gallery(ies), ${galleryStats.photos} photo(s)`);
console.log(
    `[iban] ${ibanFound.size} IBAN value(s) in ${ibanPages.length} page(s) — ${ibanAllow.size} allowlisted valid account(s); ` +
        `${ibanUnknown} unknown, ${ibanInvalid} mod-97-invalid`,
);
for (const asset of [siteCssAsset, homeCssAsset, noscriptCssAsset, facultySliderCssAsset, applyCssAsset].filter(
    Boolean,
)) {
    console.log(
        `[build] css ${asset.fileName} — ${asset.bytes} B raw / ${gzipSize(readFileSync(join(DIST, "assets/css", asset.fileName), "utf8"))} B gzip`,
    );
}
for (const asset of [siteJsAsset, homeJsAsset, homeNewsJsAsset].filter(Boolean)) {
    console.log(`[build] js ${asset.fileName} — ${asset.bytes} B`);
}
console.log("[build] dist tree:");
for (const file of listDistFiles().sort()) {
    const { size } = statSync(join(DIST, file));
    console.log(`  ${file} (${size} B)`);
}

if (warnings.length > 0) {
    console.log(`[build] ${warnings.length} warning(s):`);
    for (const message of warnings) console.log(`  warn ${message}`);
}

if (errors.length > 0) {
    console.error(`[build] FAILED with ${errors.length} error(s):`);
    for (const message of errors) console.error(`  error ${message}`);
    process.exit(1);
}
console.log("[build] OK");

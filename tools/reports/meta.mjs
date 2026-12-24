#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOM = "\uFEFF";

const csvField = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;

export function effectiveTitle(page, siteName) {
    return page.seoTitle || `${page.title} | ${siteName}`;
}

export function effectiveTitleEn(page, siteName, siteNameEn) {
    if (!page.en) return "";
    return page.en.seoTitle || `${page.en.title} | ${siteNameEn || siteName}`;
}

export function metaRows(pages, siteName, siteNameEn) {
    const rows = [];
    for (const page of pages) {
        if (page.env === "staging") continue;
        const title = effectiveTitle(page, siteName);
        const titleLength = [...title].length;
        const description = page.description || "";
        const descriptionLength = [...description].length;
        const notes = [];
        if (page.id === "home") notes.push("trimmed 171→160 chars");
        if (page.id === "notfound") notes.push("noindex host error page");
        if (titleLength > 65) notes.push(`title over 65 chars (${titleLength})`);
        if (descriptionLength < 70 || descriptionLength > 170)
            notes.push(`description OUT OF BUDGET 70–170 (${descriptionLength})`);
        rows.push({
            page,
            lang: "ar",
            url: page.path,
            title,
            titleLength,
            description,
            descriptionLength,
            note: notes.join("; "),
        });

        if (!page.en) continue;
        const titleEn = effectiveTitleEn(page, siteName, siteNameEn);
        const titleEnLength = [...titleEn].length;
        const descriptionEn = page.en.description || "";
        const descriptionEnLength = [...descriptionEn].length;
        const notesEn = [];
        if (page.en.status) notesEn.push(`en.status: ${page.en.status}`);
        notesEn.push("English — machine-authored");
        if (page.id === "notfound") notesEn.push("noindex host error page");
        if (titleEnLength > 65) notesEn.push(`title over 65 chars (${titleEnLength})`);
        if (descriptionEnLength < 70 || descriptionEnLength > 170)
            notesEn.push(`description OUT OF BUDGET 70–170 (${descriptionEnLength})`);
        rows.push({
            page,
            lang: "en",
            url: page.path === "/" ? "/en/" : `/en${page.path}`,
            title: titleEn,
            titleLength: titleEnLength,
            description: descriptionEn,
            descriptionLength: descriptionEnLength,
            note: notesEn.join("; "),
        });
    }
    return rows;
}

export function metaCsv(pages, siteName, siteNameEn) {
    const lines = ["id,lang,url,title,title_length,description,description_length,note"];
    for (const row of metaRows(pages, siteName, siteNameEn)) {
        lines.push(
            [
                csvField(row.page.id),
                csvField(row.lang),
                csvField(row.url),
                csvField(row.title),
                row.titleLength,
                csvField(row.description),
                row.descriptionLength,
                csvField(row.note),
            ].join(","),
        );
    }
    return BOM + lines.join("\n") + "\n";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const site = JSON.parse(readFileSync(join(ROOT, "site.config.json"), "utf8"));
    const registry = JSON.parse(readFileSync(join(ROOT, "src", "data", "pages.json"), "utf8"));
    const siteNameEn = (site.organization && site.organization.alternateName) || "Inaya Medical Colleges";
    const csv = metaCsv(registry.pages, site.siteName, siteNameEn);
    const outFile = join(ROOT, "_reports", "meta.csv");
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, csv);
    const rows = metaRows(registry.pages, site.siteName, siteNameEn);
    const flagged = rows.filter((row) => row.note.includes("OUT OF BUDGET") || row.note.includes("over 65"));
    console.log(`[meta] wrote _reports/meta.csv — ${rows.length} row(s)`);
    if (flagged.length > 0) {
        for (const row of flagged) console.error(`[meta] ${row.page.id}:${row.lang}: ${row.note}`);
        process.exit(1);
    }
    console.log("[meta] every title ≤ 65 and every description 70–170, both languages");
}

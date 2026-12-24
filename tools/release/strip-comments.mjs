
const JS_REGEX_KEYWORDS = new Set([
    "return",
    "typeof",
    "instanceof",
    "in",
    "of",
    "new",
    "delete",
    "void",
    "throw",
    "case",
    "do",
    "else",
    "yield",
    "await",
    "default",
    "extends",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const HTML_DIRECTIVES = new Set([
    "include",
    "layout",
    "slot",
    "endslot",
    "breadcrumbs",
    "siblings",
    "children",
    "ending-cards",
    "toc",
    "faculty",
    "program-photo",
    "labs",
    "lab-cards",
    "gallery",
    "news-home",
    "art-photo",
    "apply",
    "unit",
    "coordinator",
    "nav-links",
]);

const IDENT_RE = /[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*/uy;
const NUMBER_RE =
    /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;

function isDigit(ch) {
    return ch >= "0" && ch <= "9";
}

function removeComment(state, start, end) {
    const { src } = state;
    const out = state.out;
    const nl = out.lastIndexOf("\n");
    const before = out.slice(nl + 1);
    const onlyBefore = /^[ \t]*$/.test(before);

    let j = end;
    while (j < src.length && (src[j] === " " || src[j] === "\t")) j += 1;
    let lineBreak = "";
    if (src[j] === "\r" && src[j + 1] === "\n") lineBreak = "\r\n";
    else if (src[j] === "\r") lineBreak = "\r";
    else if (src[j] === "\n") lineBreak = "\n";
    const endsLine = lineBreak !== "" || j >= src.length;

    if (onlyBefore && endsLine) {
        state.out = out.replace(/[ \t]+$/, "");
        state.i = j + lineBreak.length;
        return;
    }
    if (endsLine) {
        state.out = out.replace(/[ \t]+$/, "");
        state.i = j;
        return;
    }
    if (/[\r\n]/.test(src.slice(start, end))) {
        const lineBreakInComment = /(\r\n|\r|\n)/.exec(src.slice(start, end));
        state.out = out.replace(/[ \t]+$/, "") + (lineBreakInComment ? lineBreakInComment[1] : "\n");
        state.i = j;
        return;
    }
    if (!onlyBefore) {
        const prev = out[out.length - 1];
        if (prev !== undefined && !/[ \t\r\n]/.test(prev) && !/[ \t\r\n]/.test(src[j])) {
            state.out = out + " ";
        }
    }
    state.i = j;
}

function stripJs(text) {
    const state = { src: text, out: "", i: 0 };
    const { src } = state;
    let prevToken = null;
    let regexAllowed = true;
    const parenStack = [];

    if (src.startsWith("\uFEFF")) {
        state.out += "\uFEFF";
        state.i = 1;
    }
    if (src.startsWith("#!", state.i)) {
        let j = state.i;
        while (j < src.length && src[j] !== "\n" && src[j] !== "\r") j += 1;
        if (src[j] === "\r" && src[j + 1] === "\n") j += 2;
        else if (src[j] === "\n" || src[j] === "\r") j += 1;
        state.out += src.slice(state.i, j);
        state.i = j;
    }

    const setToken = (type, value) => {
        prevToken = { type, value };
    };

    function scanString() {
        const quote = src[state.i];
        let j = state.i + 1;
        while (j < src.length) {
            const ch = src[j];
            if (ch === "\\") {
                j += 2;
                continue;
            }
            if (ch === quote) {
                j += 1;
                break;
            }
            if (ch === "\n" || ch === "\r") break;
            j += 1;
        }
        if (j > src.length) j = src.length;
        state.out += src.slice(state.i, j);
        state.i = j;
        setToken("string", quote);
        regexAllowed = false;
    }

    function scanTemplate() {
        state.out += "`";
        state.i += 1;
        while (state.i < src.length) {
            const ch = src[state.i];
            if (ch === "\\") {
                const end = Math.min(state.i + 2, src.length);
                state.out += src.slice(state.i, end);
                state.i = end;
                continue;
            }
            if (ch === "`") {
                state.out += "`";
                state.i += 1;
                return;
            }
            if (ch === "$" && src[state.i + 1] === "{") {
                state.out += "${";
                state.i += 2;
                const savedPrev = prevToken;
                prevToken = null;
                regexAllowed = true;
                scanCode(true);
                if (src[state.i] === "}") {
                    state.out += "}";
                    state.i += 1;
                }
                prevToken = savedPrev;
                regexAllowed = false;
                continue;
            }
            state.out += ch;
            state.i += 1;
        }
    }

    function scanRegex() {
        let j = state.i + 1;
        let inClass = false;
        let closed = false;
        while (j < src.length) {
            const ch = src[j];
            if (ch === "\\") {
                j += 2;
                continue;
            }
            if (ch === "\n" || ch === "\r") break;
            if (inClass) {
                if (ch === "]") inClass = false;
                j += 1;
                continue;
            }
            if (ch === "[") {
                inClass = true;
                j += 1;
                continue;
            }
            if (ch === "/") {
                j += 1;
                closed = true;
                break;
            }
            j += 1;
        }
        if (!closed) {
            state.out += "/";
            state.i += 1;
            regexAllowed = true;
            setToken("punct", "/");
            return;
        }
        while (j < src.length && /[A-Za-z]/.test(src[j])) j += 1;
        if (j > src.length) j = src.length;
        state.out += src.slice(state.i, j);
        state.i = j;
        setToken("regex", "");
        regexAllowed = false;
    }

    function scanCode(stopAtBrace) {
        let braceDepth = 0;
        while (state.i < src.length) {
            const ch = src[state.i];
            if (/\s/.test(ch)) {
                state.out += ch;
                state.i += 1;
                continue;
            }
            if (ch === "/" && src[state.i + 1] === "/") {
                let end = state.i + 2;
                while (end < src.length && src[end] !== "\n" && src[end] !== "\r") end += 1;
                removeComment(state, state.i, end);
                continue;
            }
            if (ch === "/" && src[state.i + 1] === "*") {
                const start = state.i;
                const close = src.indexOf("*/", start + 2);
                const end = close === -1 ? src.length : close + 2;
                if (src.startsWith("/*!", start)) {
                    state.out += src.slice(start, end);
                    state.i = end;
                } else {
                    removeComment(state, start, end);
                }
                continue;
            }
            if (ch === "/") {
                if (regexAllowed) {
                    scanRegex();
                } else {
                    state.out += "/";
                    state.i += 1;
                    regexAllowed = true;
                    setToken("punct", "/");
                }
                continue;
            }
            if (ch === "'" || ch === '"') {
                scanString();
                continue;
            }
            if (ch === "`") {
                scanTemplate();
                setToken("template", "");
                regexAllowed = false;
                continue;
            }
            if (ch === "(") {
                const control = prevToken && prevToken.type === "ident" && CONTROL_PAREN_KEYWORDS.has(prevToken.value);
                parenStack.push(Boolean(control));
                state.out += ch;
                state.i += 1;
                regexAllowed = true;
                setToken("punct", "(");
                continue;
            }
            if (ch === ")") {
                const control = parenStack.pop();
                state.out += ch;
                state.i += 1;
                regexAllowed = control === true;
                setToken("punct", ")");
                continue;
            }
            if (ch === "]") {
                state.out += ch;
                state.i += 1;
                regexAllowed = false;
                setToken("punct", "]");
                continue;
            }
            if (ch === "}") {
                if (stopAtBrace && braceDepth === 0) return;
                if (stopAtBrace) braceDepth -= 1;
                state.out += ch;
                state.i += 1;
                regexAllowed = true;
                setToken("punct", "}");
                continue;
            }
            if (ch === "{") {
                if (stopAtBrace) braceDepth += 1;
                state.out += ch;
                state.i += 1;
                regexAllowed = true;
                setToken("punct", "{");
                continue;
            }
            if (isDigit(ch) || (ch === "." && isDigit(src[state.i + 1]))) {
                NUMBER_RE.lastIndex = state.i;
                const num = NUMBER_RE.exec(src);
                if (num && num[0].length > 0) {
                    state.out += num[0];
                    state.i = NUMBER_RE.lastIndex;
                    regexAllowed = false;
                    setToken("number", num[0]);
                    continue;
                }
            }
            IDENT_RE.lastIndex = state.i;
            const ident = IDENT_RE.exec(src);
            if (ident && ident[0].length > 0) {
                const name = ident[0];
                const afterDot =
                    prevToken && prevToken.type === "punct" && (prevToken.value === "." || prevToken.value === "?.");
                state.out += name;
                state.i = IDENT_RE.lastIndex;
                setToken("ident", name);
                regexAllowed = !afterDot && JS_REGEX_KEYWORDS.has(name);
                continue;
            }
            if ((ch === "+" && src[state.i + 1] === "+") || (ch === "-" && src[state.i + 1] === "-")) {
                state.out += ch + ch;
                state.i += 2;
                regexAllowed = false;
                setToken("punct", ch + ch);
                continue;
            }
            if (ch === ".") {
                state.out += ch;
                state.i += 1;
                regexAllowed = false;
                setToken("punct", ".");
                continue;
            }
            state.out += ch;
            state.i += 1;
            regexAllowed = true;
            setToken("punct", ch);
        }
    }

    scanCode(false);
    return state.out;
}

function cssUrlOpenLength(src, i) {
    if (i > 0 && /[A-Za-z0-9_-]/.test(src[i - 1])) return 0;
    const match = /^url\s*\(/i.exec(src.slice(i, i + 32));
    return match ? match[0].length : 0;
}

function stripCss(text) {
    const state = { src: text, out: "", i: 0 };
    const { src } = state;
    while (state.i < src.length) {
        const ch = src[state.i];
        if (ch === "'" || ch === '"') {
            const quote = ch;
            let j = state.i + 1;
            while (j < src.length) {
                if (src[j] === "\\") {
                    j += 2;
                    continue;
                }
                if (src[j] === quote) {
                    j += 1;
                    break;
                }
                if (src[j] === "\n" || src[j] === "\r") break;
                j += 1;
            }
            if (j > src.length) j = src.length;
            state.out += src.slice(state.i, j);
            state.i = j;
            continue;
        }
        if (ch === "\\") {
            const end = Math.min(state.i + 2, src.length);
            state.out += src.slice(state.i, end);
            state.i = end;
            continue;
        }
        if (ch === "/" && src[state.i + 1] === "*") {
            const start = state.i;
            const close = src.indexOf("*/", start + 2);
            const end = close === -1 ? src.length : close + 2;
            if (src.startsWith("/*!", start)) {
                state.out += src.slice(start, end);
                state.i = end;
            } else {
                removeComment(state, start, end);
            }
            continue;
        }
        const urlOpen = ch === "u" || ch === "U" ? cssUrlOpenLength(src, state.i) : 0;
        if (urlOpen > 0) {
            let j = state.i + urlOpen;
            while (j < src.length) {
                const c = src[j];
                if (c === "'" || c === '"') {
                    const quote = c;
                    j += 1;
                    while (j < src.length) {
                        if (src[j] === "\\") j += 2;
                        else if (src[j] === quote) {
                            j += 1;
                            break;
                        } else j += 1;
                    }
                    continue;
                }
                if (c === "\\") {
                    j += 2;
                    continue;
                }
                if (c === ")") {
                    j += 1;
                    break;
                }
                j += 1;
            }
            if (j > src.length) j = src.length;
            state.out += src.slice(state.i, j);
            state.i = j;
            continue;
        }
        state.out += ch;
        state.i += 1;
    }
    return state.out;
}

function parseProtectedOpen(src, i) {
    const head = src.slice(i, i + 24);
    const match = /^<(script|style|pre|textarea)(?=[\s/>])/i.exec(head);
    return match ? { tag: match[1].toLowerCase(), length: match[0].length } : null;
}

function findProtectedEnd(src, from, tag) {
    const re = new RegExp(`</${tag}\\s*>`, "ig");
    re.lastIndex = from;
    const match = re.exec(src);
    return match ? match.index + match[0].length : src.length;
}

function stripHtml(text) {
    const state = { src: text, out: "", i: 0 };
    const { src } = state;
    while (state.i < src.length) {
        const lt = src.indexOf("<", state.i);
        if (lt === -1) {
            state.out += src.slice(state.i);
            state.i = src.length;
            break;
        }
        if (lt > state.i) {
            state.out += src.slice(state.i, lt);
            state.i = lt;
        }
        if (src.startsWith("<!--", state.i)) {
            const close = src.indexOf("-->", state.i + 4);
            const end = close === -1 ? src.length : close + 3;
            const body = src.slice(state.i + 4, close === -1 ? src.length : close);
            const trimmed = body.replace(/^\s+/, "");
            const directive = /^@([\w-]+)/.exec(trimmed);
            const keep =
                /^prettier-ignore\b/.test(trimmed) || (directive !== null && HTML_DIRECTIVES.has(directive[1]));
            if (keep) {
                state.out += src.slice(state.i, end);
                state.i = end;
            } else {
                removeComment(state, state.i, end);
            }
            continue;
        }
        const protectedOpen = parseProtectedOpen(src, state.i);
        if (protectedOpen) {
            const end = findProtectedEnd(src, state.i + protectedOpen.length, protectedOpen.tag);
            state.out += src.slice(state.i, end);
            state.i = end;
            continue;
        }
        state.out += "<";
        state.i += 1;
    }
    return state.out;
}

function stripHash(text) {
    const chunks = text.match(/[^\n]*\n|[^\n]+$/g) || [];
    let out = "";
    for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        const content = chunk.replace(/\r?\n$/, "");
        if (index === 0 && content.startsWith("#!")) {
            out += chunk;
            continue;
        }
        if (/^[ \t]*#/.test(content)) continue;
        out += chunk;
    }
    return out;
}

function collapseBlankRuns(text) {
    const chunks = text.match(/[^\n]*\n|[^\n]+$/g) || [];
    if (chunks.length === 0) return text;
    const out = [];
    let blankRun = [];
    const flush = () => {
        if (blankRun.length >= 3) out.push(blankRun[0]);
        else out.push(...blankRun);
        blankRun = [];
    };
    for (const chunk of chunks) {
        const content = chunk.replace(/\r?\n$/, "");
        if (/^[ \t]*$/.test(content) && chunk.endsWith("\n")) {
            blankRun.push(chunk);
        } else {
            flush();
            out.push(chunk);
        }
    }
    flush();
    return out.join("");
}

export function stripComments(text, kind) {
    if (typeof text !== "string") throw new TypeError("stripComments: text must be a string");
    switch (kind) {
        case "js":
        case "mjs":
            return collapseBlankRuns(stripJs(text));
        case "css":
            return collapseBlankRuns(stripCss(text));
        case "html":
            return collapseBlankRuns(stripHtml(text));
        case "json":
            return text;
        case "hash":
            return stripHash(text);
        default:
            throw new Error(`stripComments: unknown kind "${kind}"`);
    }
}

export default stripComments;

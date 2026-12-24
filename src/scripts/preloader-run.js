(function () {
    "use strict";

    const HOLD_CAP = 4000;
    const LOGO_TIMEOUT = 2500;
    const WATCHDOG = 6000;
    const SKIP_RATE = 4;
    const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";
    const SVG_NS = "http://www.w3.org/2000/svg";
    const root = document.documentElement;
    const variant = root.getAttribute("data-preloader");
    if (variant !== "a" && variant !== "b") return;
    const tt = window.trustedTypes;
    const policy = tt ? tt.createPolicy("inaya-svg", { createHTML: (text) => text }) : null;
    const logo = fetch(document.documentElement.getAttribute("data-preloader-logo")).then((response) => {
        if (!response.ok) throw new Error(`logo ${response.status}`);
        return response.text();
    });
    logo.catch(() => {});

    const SKIP_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"];
    const running = new Set();
    let skipping = false;
    let finished = false;
    let overlay = null;
    let releaseHold = () => {};

    const after = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    const until = (ms) => after(ms - performance.now());
    const domReady = new Promise((resolve) => {
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", resolve, { once: true });
        else resolve();
    });
    const pageLoaded = new Promise((resolve) => {
        if (document.readyState === "complete") resolve();
        else window.addEventListener("load", resolve, { once: true });
    });
    const skipped = new Promise((resolve) => {
        releaseHold = resolve;
    });

    function node(tag, className, svg) {
        const element = svg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
        if (className) element.setAttribute("class", className);
        return element;
    }

    function anim(element, keyframes, options) {
        const animation = element.animate(keyframes, { duration: 600, easing: EASE_OUT, fill: "both", ...options });
        if (skipping) animation.playbackRate = SKIP_RATE;
        running.add(animation);
        const settle = () => running.delete(animation);
        animation.finished.then(settle, settle);
        return animation;
    }

    const all = (animations) => Promise.all(animations.map((animation) => animation.finished));

    function skip() {
        if (skipping) return;
        skipping = true;
        running.forEach((animation) => {
            animation.playbackRate = SKIP_RATE;
        });
        releaseHold();
    }

    function finish() {
        if (finished) return;
        finished = true;
        SKIP_EVENTS.forEach((type) => window.removeEventListener(type, skip, { capture: true }));
        running.forEach((animation) => animation.cancel());
        if (overlay) overlay.remove();
        root.setAttribute("data-preloader-state", "done");
        document.dispatchEvent(new CustomEvent("inaya:preloader-done"));
    }

    SKIP_EVENTS.forEach((type) => window.addEventListener(type, skip, { capture: true, passive: true }));
    setTimeout(finish, Math.max(0, WATCHDOG - performance.now()));

    const EDGE_D = "M0 -1H1440V0C1060 0 800 22 720 100C640 22 380 0 0 0Z";
    const A = {
        intro(p) {
            const track = node("div", "pl-progress");
            const bar = node("span");
            track.append(bar);
            p.svg.after(track);
            let progress = 0;
            const advance = (to) => {
                if (finished) return;
                anim(bar, [{ transform: `scaleX(${progress})` }, { transform: `scaleX(${to})` }], { duration: 300 });
                progress = to;
            };
            advance(0.35);
            document.fonts.ready.then(() => advance(Math.max(progress, 0.7)));
            pageLoaded.then(() => advance(1));

            const contour = p.base.cloneNode(false);
            contour.setAttribute("class", "pl-contour");
            contour.removeAttribute("fill");
            p.crest.append(contour);
            const length = contour.getTotalLength();
            const appear = [{ opacity: 0 }, { opacity: 1 }];
            const steps = [
                anim(
                    contour,
                    [
                        { strokeDasharray: length, strokeDashoffset: length },
                        { strokeDasharray: length, strokeDashoffset: 0 },
                    ],
                    { duration: 700, easing: "cubic-bezier(0.65, 0, 0.35, 1)" },
                ),
                anim(contour, [{ opacity: 1 }, { opacity: 0 }], { delay: 950, duration: 300 }),
                anim(p.base, appear, { delay: 450, duration: 400 }),
                anim(p.disc, appear, { delay: 450, duration: 400 }),
                anim(p.carve, [{ clipPath: "inset(100% 0 0 0)" }, { clipPath: "inset(0 0 0 0)" }], {
                    delay: 550,
                    duration: 500,
                }),
                ...p.hands.map((hand, i) =>
                    anim(
                        hand,
                        [
                            { opacity: 0, transform: "translateY(6px)" },
                            { opacity: 1, transform: "none" },
                        ],
                        {
                            delay: 700 + i * 90,
                            duration: 450,
                        },
                    ),
                ),
            ];

            const ar = p.ar.getBBox();
            const nib = node("rect", "pl-nib", true);
            nib.setAttribute("x", ar.x + ar.width - 0.75);
            nib.setAttribute("y", ar.y);
            nib.setAttribute("width", 1.5);
            nib.setAttribute("height", ar.height);
            p.svg.append(nib);
            const write = { delay: 800, duration: 600 };
            steps.push(
                anim(p.ar, [{ clipPath: "inset(0 0 0 100%)" }, { clipPath: "inset(0 0 0 0)" }], write),
                anim(
                    nib,
                    [
                        { transform: "translateX(0px)", opacity: 0 },
                        { opacity: 1, offset: 0.08 },
                        { opacity: 1, offset: 0.8 },
                        { transform: `translateX(${-ar.width}px)`, opacity: 0 },
                    ],
                    write,
                ),
            );

            const en = p.en.getBBox();
            const clip = node("clipPath", null, true);
            clip.id = "pl-en-clip";
            const rect = node("rect", null, true);
            rect.setAttribute("x", en.x - 4);
            rect.setAttribute("y", en.y - 12);
            rect.setAttribute("width", en.width + 8);
            rect.setAttribute("height", en.height + 12);
            clip.append(rect);
            p.svg.append(clip);
            p.en.setAttribute("clip-path", "url(#pl-en-clip)");
            p.glyphs.forEach((glyph, i) =>
                steps.push(
                    anim(
                        glyph,
                        [
                            { opacity: 0, transform: "translateY(18px)" },
                            { opacity: 1, transform: "none" },
                        ],
                        {
                            delay: 950 + i * 18,
                            duration: 400,
                        },
                    ),
                ),
            );
            return all(steps);
        },

        exit(p) {
            const edge = node("svg", "pl-edge", true);
            edge.setAttribute("viewBox", "0 0 1440 100");
            edge.setAttribute("preserveAspectRatio", "none");
            const path = node("path", null, true);
            path.setAttribute("d", EDGE_D);
            edge.append(path);
            overlay.append(edge);
            const lift = window.innerHeight + edge.getBoundingClientRect().height;
            return all([
                anim(
                    p.stage,
                    [
                        { opacity: 1, transform: "none" },
                        { opacity: 0, transform: "scale(0.97)" },
                    ],
                    {
                        duration: 250,
                        easing: "ease-in",
                    },
                ),
                anim(overlay, [{ transform: "translateY(0px)" }, { transform: `translateY(${-lift}px)` }], {
                    delay: 200,
                    duration: 650,
                    easing: "cubic-bezier(0.7, 0, 0.2, 1)",
                }),
            ]);
        },
    };

    const B = {
        async intro(p) {
            const glow = node("div", "pl-glow");
            overlay.prepend(glow);
            p.glow = glow;

            const centre = new DOMPoint(window.innerWidth / 2, window.innerHeight / 2).matrixTransform(
                p.svg.getScreenCTM().inverse(),
            );
            const crest = p.crest.getBBox();
            const crestPx = crest.height * p.svg.getScreenCTM().d;
            const scale = Math.min(2.2, Math.max(1.5, 150 / crestPx));
            const dx = centre.x - (crest.x + crest.width / 2);
            const dy = centre.y - (crest.y + crest.height / 2);
            const big = `translate(${dx}px, ${dy}px) scale(${scale})`;
            anim(
                p.crest,
                [
                    { opacity: 0, filter: "blur(8px)", transform: `translate(${dx}px, ${dy}px) scale(${scale * 0.9})` },
                    { opacity: 1, filter: "blur(0px)", transform: big },
                ],
                { duration: 500 },
            );
            await Promise.race([after(300), skipped]);

            const light = getComputedStyle(root).getPropertyValue("--light").trim();
            const cap = until(HOLD_CAP);
            const milestones = [domReady, document.fonts.ready, pageLoaded, pageLoaded];
            const insets = ["75%", "50%", "25%", "0%"];
            let from = "100%";
            for (let i = 0; i < insets.length; i++) {
                await Promise.race([milestones[i], skipped, cap]);
                if (i === 0) p.hands.forEach((hand) => anim(hand, [{ opacity: 0 }, { opacity: 1 }], { duration: 300 }));
                anim(
                    p.carve,
                    [
                        { filter: "drop-shadow(0 0 0 transparent)" },
                        { filter: `drop-shadow(0 0 6px ${light})`, offset: 0.4 },
                        { filter: "drop-shadow(0 0 0 transparent)" },
                    ],
                    { duration: 320, fill: "none" },
                );
                await anim(p.carve, [{ clipPath: `inset(${from} 0 0 0)` }, { clipPath: `inset(${insets[i]} 0 0 0)` }], {
                    duration: 220,
                }).finished;
                from = insets[i];
            }

            const hidden = { clipPath: "inset(0 0 0 100%)", transform: "translateX(12px)" };
            const shown = { clipPath: "inset(0 0 0 0)", transform: "translateX(0px)" };
            await all([
                anim(p.crest, [{ transform: big }, { transform: "translate(0px, 0px) scale(1)" }], {
                    delay: 80,
                    duration: 650,
                }),
                anim(p.ar, [hidden, shown], { delay: 200, duration: 600 }),
                anim(p.en, [hidden, shown], { delay: 260, duration: 600 }),
            ]);
            await Promise.race([after(150), skipped]);
        },

        exit(p) {
            const ctm = p.svg.getScreenCTM();
            const crest = p.crest.getBBox();
            const cx = crest.x + crest.width / 2;
            const cy = crest.y + crest.height / 2;
            const R = 20000;
            const aperture = node("svg", "pl-aperture", true);
            const frame = node("g", null, true);
            frame.setAttribute("transform", `matrix(${ctm.a} ${ctm.b} ${ctm.c} ${ctm.d} ${ctm.e} ${ctm.f})`);
            const hole = node("path", "pl-hole", true);
            hole.setAttribute("fill-rule", "evenodd");
            hole.setAttribute("d", `M${cx - R} ${cy - R}h${2 * R}v${2 * R}h${-2 * R}z${p.base.getAttribute("d")}`);
            frame.append(hole);
            aperture.append(frame);
            overlay.prepend(aperture);
            overlay.classList.add("is-open");

            const sx = ctm.a * cx + ctm.e;
            const sy = ctm.d * cy + ctm.f;
            const reach = Math.max(
                ...[
                    [0, 0],
                    [window.innerWidth, 0],
                    [0, window.innerHeight],
                    [window.innerWidth, window.innerHeight],
                ].map(([x, y]) => Math.hypot(x - sx, y - sy)),
            );
            const inner = 0.3 * crest.height * ctm.d;
            const fade = [{ opacity: 1 }, { opacity: 0 }];
            return all([
                anim(p.svg, fade, { duration: 150, easing: "linear" }),
                anim(p.glow, fade, { duration: 150, easing: "linear" }),
                anim(hole, [{ transform: "scale(1)" }, { transform: `scale(${(1.1 * reach) / inner})` }], {
                    delay: 100,
                    duration: 650,
                    easing: "cubic-bezier(0.7, 0, 0.15, 1)",
                }),
            ]);
        },
    };

    async function start() {
        let svg = null;
        try {
            const text = await Promise.race([
                logo,
                until(LOGO_TIMEOUT).then(() => {
                    throw new Error("logo timeout");
                }),
            ]);
            const markup = policy ? policy.createHTML(text) : text;
            const parsed = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement;
            if (parsed.localName === "svg" && !parsed.querySelector("parsererror"))
                svg = document.importNode(parsed, true);
        } catch {
            svg = null;
        }
        if (finished) return;

        overlay = node("div", "preloader");
        overlay.setAttribute("data-variant", variant);
        overlay.setAttribute("aria-hidden", "true");
        const stage = node("div", "pl-stage");
        overlay.append(stage);
        if (svg) {
            svg.setAttribute("class", "pl-logo");
            svg.setAttribute("focusable", "false");
            stage.append(svg);
        }
        document.body.prepend(overlay);
        root.setAttribute("data-preloader-state", "running");

        try {
            if (!svg) {
                await anim(overlay, [{ opacity: 1 }, { opacity: 0 }], { duration: 300 }).finished;
                return;
            }
            const p = {
                svg,
                stage,
                crest: svg.querySelector(".lg-crest"),
                base: svg.querySelector(".lg-base"),
                disc: svg.querySelector(".lg-disc"),
                carve: svg.querySelector(".lg-carve"),
                hands: [...svg.querySelectorAll(".lg-hand")],
                en: svg.querySelector(".lg-en"),
                ar: svg.querySelector(".lg-ar"),
                glyphs: [...svg.querySelectorAll(".lg-en > path")],
            };
            const play = variant === "a" ? A : B;
            await play.intro(p);
            await Promise.race([pageLoaded, skipped, until(HOLD_CAP)]);
            await play.exit(p);
        } catch {
        } finally {
            finish();
        }
    }

    domReady.then(start);
})();

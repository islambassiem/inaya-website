(() => {
    const reduce = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    for (const root of document.querySelectorAll("[data-faculty-carousel]")) {
        const track = root.querySelector(".fac-track");
        const prev = root.querySelector(".fac-prev");
        const next = root.querySelector(".fac-next");
        const dotsBox = root.querySelector(".fc-dots");
        const cards = [...root.querySelectorAll(".fac-slide")];
        if (!track || !prev || !next || !dotsBox || cards.length === 0) continue;

        const pageLabel = root.getAttribute("data-page-label") || "";
        const sign = () => (getComputedStyle(track).direction === "rtl" ? -1 : 1);
        const gap = () => parseFloat(getComputedStyle(track.firstElementChild).columnGap) || 0;
        const step = () => {
            const size = cards[0].getBoundingClientRect().width + gap();
            return Math.max(1, Math.floor((track.clientWidth + gap()) / size)) * size;
        };
        const maxOffset = () => Math.max(0, track.scrollWidth - track.clientWidth);
        const offset = () => Math.abs(track.scrollLeft);
        const scrollToOffset = (value) =>
            track.scrollTo({ left: sign() * value, behavior: reduce() ? "auto" : "smooth" });

        let dots = [];
        const buildDots = () => {
            const pages = maxOffset() <= 1 ? 1 : Math.ceil(maxOffset() / step() - 0.05) + 1;
            if (pages === dots.length) return;
            dotsBox.replaceChildren();
            dots = Array.from({ length: pages }, (_, index) => {
                const dot = document.createElement("button");
                dot.type = "button";
                dot.className = "fc-dot";
                dot.setAttribute("aria-label", `${pageLabel} ${index + 1}`);
                dot.setAttribute("aria-controls", track.id);
                dot.addEventListener("click", () => scrollToOffset(Math.min(index * step(), maxOffset())));
                dotsBox.append(dot);
                return dot;
            });
            dotsBox.hidden = pages <= 1;
        };

        const update = () => {
            const at = offset();
            const max = maxOffset();
            prev.disabled = at <= 1;
            next.disabled = at >= max - 1;
            const active = at >= max - 1 ? dots.length - 1 : Math.round(at / step());
            dots.forEach((dot, index) => {
                if (index === active) dot.setAttribute("aria-current", "true");
                else dot.removeAttribute("aria-current");
            });
        };

        let frame = 0;
        const onScroll = () => {
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                update();
            });
        };

        prev.addEventListener("click", () => scrollToOffset(Math.max(0, offset() - step())));
        next.addEventListener("click", () => scrollToOffset(Math.min(maxOffset(), offset() + step())));
        track.addEventListener("scroll", onScroll, { passive: true });

        const measure = () => {
            const remeasure = () => {
                buildDots();
                update();
            };
            if ("ResizeObserver" in window) new ResizeObserver(remeasure).observe(track);
            else window.addEventListener("resize", remeasure, { passive: true });
            if ("IntersectionObserver" in window) {
                const inView = new IntersectionObserver(
                    (entries) =>
                        entries.forEach((entry) =>
                            entry.target.classList.toggle("is-on", entry.intersectionRatio > 0.6),
                        ),
                    { root: track, threshold: [0, 0.6, 1] },
                );
                cards.forEach((card) => inView.observe(card));
            }
            remeasure();
        };

        if ("IntersectionObserver" in window) {
            const near = new IntersectionObserver(
                (entries) => {
                    if (entries.some((entry) => entry.isIntersecting)) {
                        near.disconnect();
                        measure();
                    }
                },
                { rootMargin: "600px 0px" },
            );
            near.observe(root);

            cards.forEach((card, index) => card.style.setProperty("--fc-delay", `${Math.min(index, 5) * 0.08}s`));
            const entrance = new IntersectionObserver(
                (entries) => {
                    if (entries.some((entry) => entry.isIntersecting)) {
                        root.classList.add("is-in");
                        entrance.disconnect();
                    }
                },
                { threshold: 0.2 },
            );
            entrance.observe(root);
        } else {
            root.classList.add("is-in");
            cards.forEach((card) => card.classList.add("is-on"));
        }

        prev.hidden = false;
        next.hidden = false;
        prev.disabled = true;
        root.classList.add("is-ready");
        if (!("IntersectionObserver" in window)) measure();
    }
})();

(() => {
    const params = new URLSearchParams(window.location.search);
    const groups = new Map();
    for (const node of document.querySelectorAll("[data-review]")) {
        const kind = node.getAttribute("data-review");
        if (!kind) continue;
        if (!groups.has(kind)) groups.set(kind, []);
        groups.get(kind).push(node);
    }
    for (const [kind, nodes] of groups) {
        const requested = params.get(kind);
        const fallback = nodes[0].getAttribute("data-review-default") || "";
        const target =
            requested !== null && nodes.some((node) => node.getAttribute("data-variant") === requested)
                ? requested
                : fallback;
        for (const node of nodes) {
            node.hidden = node.getAttribute("data-variant") !== target;
        }
    }
})();

(function () {
    "use strict";

    const DEFAULT_VARIANT = "b";
    const LOGO_URL = "/assets/images/brand/logo-full.svg";
    const SESSION_KEY = "inaya:preloader";

    const run = document.currentScript && document.currentScript.getAttribute("data-run");
    if (!run) return;
    const param = new URLSearchParams(location.search).get("preloader");
    if (param === "off") return;
    const forced = param === "a" || param === "b" ? param : null;
    if (!forced) {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        if (document.visibilityState === "hidden" || navigator.webdriver) return;
        try {
            if (sessionStorage.getItem(SESSION_KEY)) return;
            sessionStorage.setItem(SESSION_KEY, "1");
        } catch {
            return;
        }
    }

    document.documentElement.setAttribute("data-preloader", forced || DEFAULT_VARIANT);
    document.documentElement.setAttribute("data-preloader-logo", LOGO_URL);
    const preload = document.createElement("link");
    preload.rel = "preload";
    preload.as = "fetch";
    preload.crossOrigin = "anonymous";
    preload.href = LOGO_URL;
    document.head.append(preload);
    import(run).catch(() => {});
})();

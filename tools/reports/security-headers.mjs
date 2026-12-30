
export const CSP_DIRECTIVES = [
    "default-src 'self'",
    "script-src 'self' https://console.widers.net",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'self'",
    "worker-src 'none'",
    "frame-src https://www.google.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
    "require-trusted-types-for 'script'",
    "trusted-types inaya-svg",
    "upgrade-insecure-requests",
];
export const CSP = CSP_DIRECTIVES.join("; ");

export const SECURITY_HEADERS = [
    ["Strict-Transport-Security", "max-age=63072000; includeSubDomains"],
    ["Content-Security-Policy", CSP],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "strict-origin-when-cross-origin"],
    [
        "Permissions-Policy",
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=(), " +
            "accelerometer=(), gyroscope=(), magnetometer=(), bluetooth=(), hid=(), serial=(), display-capture=()",
    ],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["Cross-Origin-Resource-Policy", "same-origin"],
    ["X-Frame-Options", "DENY"],
];

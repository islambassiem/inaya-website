
export function normaliseIban(value) {
    return String(value)
        .replace(/[\s\u00a0-]/g, "")
        .toUpperCase();
}

export function looksLikeIban(value) {
    return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normaliseIban(value));
}

export function ibanMod97(value) {
    const rearranged = normaliseIban(value).slice(4) + normaliseIban(value).slice(0, 4);
    let remainder = 0;
    for (const char of rearranged) {
        const code = char >= "A" && char <= "Z" ? String(char.charCodeAt(0) - 55) : char;
        if (!/^\d+$/.test(code)) return NaN;
        remainder = Number(String(remainder) + code) % 97;
    }
    return remainder;
}

export function isValidIban(value) {
    return looksLikeIban(value) && ibanMod97(value) === 1;
}

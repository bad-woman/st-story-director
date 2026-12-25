const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const FNV_MASK_64 = 0xffffffffffffffffn;

const PAIRED_STRIP_PATTERNS = [
    /<tableEdit\b[^>]*>[\s\S]*?<\/tableEdit>/gi,
    /<tableThink\b[^>]*>[\s\S]*?<\/tableThink>/gi,
    /<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi,
    /<Analysis\b[^>]*>[\s\S]*?<\/Analysis>/gi,
    /<status_current_variable\b[^>]*>[\s\S]*?<\/status_current_variable>/gi,
    /<StatusPlaceHolderImpl\b[^>]*>[\s\S]*?<\/StatusPlaceHolderImpl>/gi,
    /<status(?:\s+[^>]*)?>[\s\S]*?<\/status>/gi,
    /<think\b[^>]*>[\s\S]*?<\/think>/gi,
    /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
    /<thought\b[^>]*>[\s\S]*?<\/thought>/gi,
    /<style\b[^>]*>[\s\S]*?<\/style>/gi,
];

const SELF_CLOSING_STRIP_PATTERNS = [
    /<StatusPlaceHolderImpl\b[^>]*\/?>/gi,
];

const DETAILS_PAIR_RE = /<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details>/gi;
const DETAILS_FALLBACK_RE = /<details\b[^>]*>[\s\S]*?<\/details>/gi;
const FENCED_HTML_RE = /```(?:html|htm)\b[^\n]*\n[\s\S]*?```/gi;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

/**
 * Deterministically strips plugin/status/thinking/HTML markup from prose
 * without mutating the caller's input.
 * @param {string} rawText
 * @returns {string}
 */
export function sanitizeProse(rawText) {
    if (rawText === null || rawText === undefined) {
        return '';
    }
    let text = String(rawText).replace(/\r\n?/g, '\n');

    text = text.replace(FENCED_HTML_RE, '');

    for (const pattern of PAIRED_STRIP_PATTERNS) {
        text = text.replace(pattern, '');
    }

    for (const pattern of SELF_CLOSING_STRIP_PATTERNS) {
        text = text.replace(pattern, '');
    }

    // Peel nested <details>...</details> from innermost outward (up to 4 passes).
    for (let i = 0; i < 4; i++) {
        const next = text.replace(DETAILS_PAIR_RE, '');
        if (next === text) {
            break;
        }
        text = next;
    }
    text = text.replace(DETAILS_FALLBACK_RE, '');

    text = text
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return text;
}

/**
 * Pure BigInt FNV-1a 64-bit hash returning 16 lowercase hex characters.
 * @param {string} text
 * @returns {string}
 */
export function fnv1a64(text) {
    const str = String(text ?? '');
    let bytes;
    if (typeof TextEncoder !== 'undefined') {
        bytes = new TextEncoder().encode(str);
    } else {
        bytes = [];
        for (let i = 0; i < str.length; i++) {
            const code = str.charCodeAt(i);
            if (code < 0x80) {
                bytes.push(code);
            } else if (code < 0x800) {
                bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
            } else {
                bytes.push(
                    0xe0 | (code >> 12),
                    0x80 | ((code >> 6) & 0x3f),
                    0x80 | (code & 0x3f),
                );
            }
        }
    }

    let hash = FNV_OFFSET_BASIS_64;
    for (let i = 0; i < bytes.length; i++) {
        hash ^= BigInt(bytes[i]);
        hash = (hash * FNV_PRIME_64) & FNV_MASK_64;
    }
    return hash.toString(16).padStart(16, '0');
}

/**
 * Computes FNV-1a 64-bit digest over sanitized prose.
 * @param {string} rawText
 * @returns {string}
 */
export function hashSanitizedProse(rawText) {
    return fnv1a64(sanitizeProse(rawText));
}

/**
 * Lightweight mixed CJK/ASCII token estimator.
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
    const str = String(text ?? '');
    if (!str) {
        return 0;
    }
    const cjkMatches = str.match(CJK_CHAR_RE);
    const cjk = cjkMatches ? cjkMatches.length : 0;
    const other = Math.max(0, str.length - cjk);
    return Math.ceil(cjk * 0.75 + other / 3.8);
}

/**
 * Clean Unicode code-point safe truncation with ellipsis.
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function truncateText(text, maxChars) {
    const str = String(text ?? '');
    const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
    if (limit === 0) {
        return '';
    }
    if (str.length <= limit) {
        return str;
    }
    const chars = Array.from(str);
    if (chars.length <= limit) {
        return str;
    }
    if (limit <= 3) {
        return chars.slice(0, limit).join('');
    }
    return `${chars.slice(0, limit - 3).join('').trimEnd()}...`;
}

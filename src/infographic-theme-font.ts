/**
 * The document theme's body font, for infographic text.
 *
 * An infographic sits in a page set in the theme's body font, so its labels are
 * set in that font too, not in Arial. The one exception is an infographic theme
 * that names a font of its own and that this tool ships (`hand-drawn`, see
 * infographic-fonts.ts): its look is the point, so it keeps that font.
 *
 * Text is wrapped without a browser, so the font is only usable when its file
 * can be read for its metrics (font-metrics.ts). The family is looked for the way
 * WeasyPrint looks for it: each family of the theme's `fontFamily.body` stack in
 * order, as an `@font-face` the theme declares (its stylesheet and that
 * stylesheet's `@import`s, the style's `fontImport`, the manifest's `fonts`), or
 * else as an installed font. The first family found wins; a generic family
 * (`sans-serif`) or the end of the stack means Arial, as before.
 *
 * - A web font is **embedded** in each SVG, as infographic-fonts.ts embeds its
 *   bundled font, because a browser renders an `<img>` SVG as its own document,
 *   which the page's fonts never reach.
 * - An installed font is **referenced by name, never embedded**. Its file is read
 *   for the metrics only: copying a system font into a document someone else
 *   receives is redistributing it.
 *
 * This module is pure: the I/O (fetching, reading files, asking fontconfig) is
 * passed in, so the rules are testable without a network or a font install.
 */

import { cssFontFormat, fontMimeType, parseFontMetrics, textWidth } from './font-metrics';
import type { InfographicTextFont } from './infographic-svg';

/** One face of the font, as bytes. */
export interface InfographicFontFace {
    bytes: Uint8Array;
    /** Face index inside a collection (`.ttc`); 0 otherwise. */
    index: number;
}

/** The font infographic text is set in, as the worker receives it. */
export interface InfographicFont {
    family: string;
    /** Whether the faces are embedded in the SVG (a web font) or referenced by name (installed). */
    embed: boolean;
    regular: InfographicFontFace;
    /** A real bold face (600 or heavier). Absent: bold is synthesised, and measured as regular × 1.08. */
    bold?: InfographicFontFace;
}

/** Where the theme says its fonts are. */
export interface ThemeFontSources {
    /** The theme's `fontFamily.body` stack, after the style's override. */
    fontStack: string;
    /**
     * The export's stylesheet with its local `@import`s and local font files
     * inlined, if any. A function is called only when a declared face is
     * needed, inside the resolution, so reading the file cannot fail an export.
     */
    stylesheetCss: string | null | (() => string | null);
    /** The manifest's `fonts` entries. */
    fonts: ReadonlyArray<{ family: string; url: string; weight: number; style?: string }>;
    /** The style's `fontImport` stylesheet URL. */
    fontImport?: string;
}

/** The I/O the resolution needs, injected. */
export interface ThemeFontIo {
    /** Fetches a stylesheet. */
    fetchText(url: string): Promise<string>;
    /** Fetches a font file (`data:` URLs included). */
    fetchBytes(url: string): Promise<Uint8Array>;
    /** The installed font file for exactly this family, or null. `bold` asks for a weight of 600 or more. */
    installedFont(family: string, bold: boolean): Promise<InfographicFontFace | null>;
    /** Says why a candidate was passed over. */
    note(message: string): void;
}

// ── CSS parsing ───────────────────────────────────────────────────────────────

/** Families CSS resolves itself; one ends the search, since WeasyPrint stops there too. */
const GENERIC_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'emoji', 'math', 'fangsong',
    'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
]);
// `-apple-system` and `BlinkMacSystemFont` are not here: they are names only
// browsers know, and WeasyPrint skips a family it cannot find and goes on.

export const isGenericFamily = (family: string): boolean => GENERIC_FAMILIES.has(family.toLowerCase());

/** The family names of a CSS `font-family` value, in order, unquoted. */
export function parseFontStack(stack: string): string[] {
    const families: string[] = [];
    const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^,]+))\s*(?:,|$)/gy;
    let m: RegExpExecArray | null;
    while (re.lastIndex < stack.length && (m = re.exec(stack))) {
        const quoted = m[1] ?? m[2];
        const name = quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : m[3].trim().replace(/\s+/g, ' ');
        if (name) families.push(name);
        if (m[0] === '') break;
    }
    return families;
}

/** One `@font-face` rule: what it is for, and where its file is. */
export interface FontFaceRule {
    family: string;
    style: string;
    /** `[min, max]`; a single weight has min = max. */
    weight: [number, number];
    /** `url()` sources in order, resolved against the stylesheet's own URL. */
    urls: string[];
    /** `unicode-range` as inclusive code point ranges; absent means every character. */
    ranges?: Array<[number, number]>;
}

/** A `unicode-range` value as inclusive ranges: `U+0000-00FF, U+0131, U+02??`. */
export function parseUnicodeRange(value: string): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    for (const part of value.split(',')) {
        const m = /^\s*u\+([0-9a-f?]{1,6})(?:-([0-9a-f]{1,6}))?\s*$/i.exec(part);
        if (!m) continue;
        if (m[1].includes('?')) {
            ranges.push([parseInt(m[1].replace(/\?/g, '0'), 16), parseInt(m[1].replace(/\?/g, 'f'), 16)]);
        } else {
            const start = parseInt(m[1], 16);
            ranges.push([start, m[2] ? parseInt(m[2], 16) : start]);
        }
    }
    return ranges;
}

/** The character a face must have to set the labels: Latin small a. */
const LATIN_A = 0x61;

const covers = (rule: FontFaceRule, cp: number): boolean =>
    !rule.ranges || rule.ranges.some(([lo, hi]) => cp >= lo && cp <= hi);

const cssWeight = (value: string): number => {
    const v = value.trim().toLowerCase();
    if (v === 'normal') return 400;
    if (v === 'bold') return 700;
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 400;
};

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * A declaration block split at its semicolons, but not at one inside quotes or
 * parentheses: an inlined font is `url(data:font/ttf;base64,…)`.
 */
export function splitDeclarations(block: string): string[] {
    const out: string[] = [];
    let depth = 0, quote = '', start = 0;
    for (let i = 0; i < block.length; i++) {
        const c = block[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if (c === ';' && depth === 0) { out.push(block.slice(start, i)); start = i + 1; }
    }
    out.push(block.slice(start));
    return out;
}

/** Every `@font-face` in `css`. Relative `url()`s are resolved against `baseUrl` when given. */
export function parseFontFaces(css: string, baseUrl?: string): FontFaceRule[] {
    const rules: FontFaceRule[] = [];
    for (const m of stripComments(css).matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
        const decls = new Map<string, string>();
        for (const decl of splitDeclarations(m[1])) {
            const i = decl.indexOf(':');
            if (i > 0) decls.set(decl.slice(0, i).trim().toLowerCase(), decl.slice(i + 1).trim());
        }
        const family = parseFontStack(decls.get('font-family') ?? '')[0];
        const src = decls.get('src');
        if (!family || !src) continue;

        const urls: string[] = [];
        for (const u of src.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
            const ref = (u[1] ?? u[2] ?? u[3] ?? '').trim();
            if (!ref) continue;
            if (ref.startsWith('data:')) { urls.push(ref); continue; }
            try { urls.push(baseUrl ? new URL(ref, baseUrl).toString() : new URL(ref).toString()); }
            catch { /* a relative url with nothing to resolve it against */ }
        }
        if (!urls.length) continue;

        const weights = (decls.get('font-weight') ?? '400').split(/\s+/).filter(Boolean).map(cssWeight);
        const range = decls.get('unicode-range');
        rules.push({
            family,
            style: (decls.get('font-style') ?? 'normal').split(/\s+/)[0].toLowerCase(),
            weight: [weights[0], weights[1] ?? weights[0]],
            urls,
            ...(range ? { ranges: parseUnicodeRange(range) } : {}),
        });
    }
    return rules;
}

/** The remote (`http`, `https`) `@import` URLs of `css`, resolved against `baseUrl` when given. */
export function remoteImportUrls(css: string, baseUrl?: string): string[] {
    const urls: string[] = [];
    for (const m of stripComments(css).matchAll(/@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])/gi)) {
        try {
            const url = new URL((m[1] ?? m[2]).trim(), baseUrl).toString();
            if (/^https?:/i.test(url)) urls.push(url);
        } catch { /* relative, with nothing to resolve it against: a local import, already inlined */ }
    }
    return urls;
}

/**
 * The face CSS font matching would pick for upright text of `family` at 400
 * (`bold` false) or 700 (`bold` true), or null.
 *
 * A bold request takes only a face of 600 or heavier: anything lighter is what a
 * renderer emboldens synthetically, which the caller measures with a factor.
 */
export function pickFace(rules: readonly FontFaceRule[], family: string, bold: boolean): FontFaceRule | null {
    const want = family.toLowerCase();
    // Only faces that cover Latin letters: a Google Fonts stylesheet splits one
    // weight into subsets (cyrillic, greek, latin-ext, latin), each with its own
    // `unicode-range`, and only the latin one sets these labels.
    const upright = rules.filter(r => r.family.toLowerCase() === want && r.style === 'normal' && covers(r, LATIN_A));
    // CSS font matching (Fonts 4 §5.2), as a rank: lower wins. For 400: a face
    // covering 400, then faces up to 500 lightest first, then lighter faces
    // heaviest first, then heavier lightest first. For 700: heavier faces
    // lightest first, then lighter heaviest first.
    const distance = (r: FontFaceRule): number => {
        const [min, max] = r.weight;
        if (bold) {
            if (700 >= min && 700 <= max) return 0;
            return min > 700 ? (min - 700) : 1000 + (700 - max);
        }
        if (400 >= min && 400 <= max) return 0;
        if (min > 400 && min <= 500) return min - 400;
        return max < 400 ? 1000 + (400 - max) : 2000 + (min - 500);
    };
    const best = upright
        .filter(r => !bold || r.weight[1] >= 600)
        .sort((a, b) => distance(a) - distance(b))[0];
    return best ?? null;
}

// ── Resolution ────────────────────────────────────────────────────────────────

const errorText = (err: unknown): string => err instanceof Error ? err.message : String(err);

/**
 * Whether `face` can set the labels: its file parses, and it has a glyph for
 * Latin letters. Returns its metrics' `variable` flag, or null when unusable.
 */
function checkFace(face: InfographicFontFace, what: string, io: ThemeFontIo): { variable: boolean } | null {
    try {
        const metrics = parseFontMetrics(face.bytes, face.index);
        if (!metrics.hasGlyph(LATIN_A)) { io.note(`${what} has no Latin letters`); return null; }
        return { variable: metrics.variable };
    } catch (err: unknown) {
        io.note(`${what} not usable (${errorText(err)})`);
        return null;
    }
}

/** Fetches the first source of `rule` that is a usable font file. */
async function loadFace(rule: FontFaceRule, io: ThemeFontIo): Promise<{ face: InfographicFontFace; variable: boolean } | null> {
    for (const url of rule.urls) {
        let bytes: Uint8Array;
        try { bytes = await io.fetchBytes(url); }
        catch (err: unknown) { io.note(`font file for "${rule.family}" not usable (${errorText(err)})`); continue; }
        const face = { bytes, index: 0 };
        const ok = checkFace(face, `font file for "${rule.family}"`, io);
        if (ok) return { face, variable: ok.variable };
    }
    return null;
}

const sameFace = (a: InfographicFontFace, b: InfographicFontFace): boolean =>
    a.index === b.index && a.bytes.length === b.bytes.length && Buffer.from(a.bytes).equals(Buffer.from(b.bytes));

/** Every `@font-face` the theme declares, its remote imports followed up to a few levels deep. */
async function declaredFaces(sources: ThemeFontSources, io: ThemeFontIo): Promise<FontFaceRule[]> {
    const rules: FontFaceRule[] = sources.fonts.map(f => ({
        family: f.family,
        style: (f.style ?? 'normal').toLowerCase(),
        weight: [f.weight, f.weight],
        urls: [f.url],
    }));

    const seen = new Set<string>();
    const follow = async (url: string, depth: number): Promise<void> => {
        if (seen.has(url) || depth > 3) return;
        seen.add(url);
        let css: string;
        try { css = await io.fetchText(url); }
        catch (err: unknown) {
            io.note(`could not fetch ${url} (${errorText(err)})`);
            return;
        }
        rules.push(...parseFontFaces(css, url));
        for (const next of remoteImportUrls(css, url)) await follow(next, depth + 1);
    };

    const stylesheet = typeof sources.stylesheetCss === 'function' ? sources.stylesheetCss() : sources.stylesheetCss;
    if (stylesheet) {
        rules.push(...parseFontFaces(stylesheet));
        for (const url of remoteImportUrls(stylesheet)) await follow(url, 1);
    }
    if (sources.fontImport) await follow(sources.fontImport, 1);
    return rules;
}

/**
 * The theme's body font as infographic text can use it, or null for Arial.
 *
 * Remote stylesheets are fetched only when a declared family is needed, which is
 * every time the stack reaches one; an installed family ahead of it in the stack
 * is found first and nothing is fetched.
 */
export async function resolveInfographicFont(sources: ThemeFontSources, io: ThemeFontIo): Promise<InfographicFont | null> {
    let declared: Promise<FontFaceRule[]> | null = null;
    const faces = (): Promise<FontFaceRule[]> => (declared ??= declaredFaces(sources, io));

    for (const family of parseFontStack(sources.fontStack)) {
        if (isGenericFamily(family)) return null;

        const rules = await faces();
        const regularRule = pickFace(rules, family, false);
        if (regularRule) {
            const regular = await loadFace(regularRule, io);
            if (regular) {
                const boldRule = pickFace(rules, family, true);
                // A variable face (a weight range, or an `fvar` table) is one file
                // for every weight; its widths are its default instance's, not
                // bold's, so bold is then left to synthesis and measured as such.
                const boldLoaded = boldRule && boldRule !== regularRule && boldRule.weight[0] === boldRule.weight[1]
                    ? await loadFace(boldRule, io) : null;
                const bold = boldLoaded && !boldLoaded.variable && !sameFace(boldLoaded.face, regular.face) ? boldLoaded.face : null;
                return { family, embed: true, regular: regular.face, ...(bold ? { bold } : {}) };
            }
        }

        const installed = await io.installedFont(family, false);
        if (installed) {
            if (!checkFace(installed, `installed font "${family}"`, io)) continue;
            const bold = await io.installedFont(family, true);
            const boldOk = bold && !sameFace(bold, installed) ? checkFace(bold, `installed bold "${family}"`, io) : null;
            const usableBold = bold && boldOk && !boldOk.variable ? bold : null;
            return { family, embed: false, regular: installed, ...(usableBold ? { bold: usableBold } : {}) };
        }
    }
    return null;
}

// ── Use, in the worker ────────────────────────────────────────────────────────

/** The widths and line metrics of `font`, for infographic-svg.ts. */
export function infographicTextFont(font: InfographicFont): InfographicTextFont {
    const regular = parseFontMetrics(font.regular.bytes, font.regular.index);
    const bold = font.bold ? parseFontMetrics(font.bold.bytes, font.bold.index) : null;
    return {
        measure: (text, size) => textWidth(regular, text, size),
        ...(bold ? { measureBold: (text: string, size: number) => textWidth(bold, text, size) } : {}),
        ascent: regular.ascender / regular.unitsPerEm,
        descent: regular.descender / regular.unitsPerEm,
    };
}

/**
 * A family name as a CSS string body. Quotes and backslashes are escaped for
 * CSS; `&` and `<` as CSS hex escapes too, since the rule lands in an SVG
 * `<style>`, where XML would read them first.
 */
export const cssStringBody = (family: string): string =>
    family.replace(/["\\]/g, '\\$&').replace(/&/g, '\\26 ').replace(/</g, '\\3c ').replace(/>/g, '\\3e ');

const faceRule = (family: string, face: InfographicFontFace, weight: string): string => {
    const format = cssFontFormat(face.bytes);
    const base64 = Buffer.from(face.bytes).toString('base64');
    return `@font-face{font-family:"${cssStringBody(family)}";`
         + `src:url(data:${fontMimeType(face.bytes)};base64,${base64})${format ? ` format("${format}")` : ''};`
         + `font-weight:${weight};font-style:normal;}`;
};

/**
 * The `@font-face` rules to embed in one SVG: none for an installed font; the
 * regular face, and the bold face only when the SVG sets bold text.
 *
 * The bold face is declared at 700 whatever weight it was published at, so a
 * renderer asked for `bold` takes it rather than emboldening the regular face.
 */
export function infographicFontFaceCss(font: InfographicFont, needsBold: boolean): string {
    if (!font.embed) return '';
    const rules = [faceRule(font.family, font.regular, '400')];
    if (needsBold && font.bold) rules.push(faceRule(font.family, font.bold, '700'));
    return rules.join('');
}

/** Whether the library's raw SVG sets any text bold. */
export function setsBoldText(rawSvg: string): boolean {
    // The CSS form (`style="font-weight: bold"`) and the attribute form (`font-weight="bold"`).
    return /font-weight\s*(?::|=\s*["']?)\s*(?:bold(?:er)?|[6-9]00)\b/i.test(rawSvg);
}

/**
 * Horizontal metrics read straight from a font file: how wide each character
 * sets, and the ascender and descender a line box is built from.
 *
 * Infographic text is laid out without a browser, so the width of every line is
 * computed here. A bundled metrics table (measury) covers only the fonts it
 * ships; a theme's body font can be anything, so its own file is read instead.
 * That is the one source that agrees with what WeasyPrint and a browser draw.
 *
 * Only what layout needs is parsed: `head` (units per em), `hhea` (ascender,
 * descender, metric count), `hmtx` (advance widths) and `cmap` (character to
 * glyph). Kerning is ignored, as measury ignores it; it moves a line by a pixel
 * or two, inside the wrap tolerance.
 *
 * Formats: TrueType and OpenType (`.ttf`, `.otf`), collections (`.ttc`), WOFF
 * and WOFF2. Pure: bytes in, metrics out, no I/O.
 */

import * as zlib from 'zlib';

/** What layout needs from one font. */
export interface FontMetrics {
    unitsPerEm: number;
    /** `hhea` ascender, in font units, positive. */
    ascender: number;
    /** `hhea` descender, in font units, positive (the table stores it negative). */
    descender: number;
    /** Advance width of one code point, in font units; the missing glyph's for an unmapped one. */
    advance(codePoint: number): number;
    /** Whether the character map gives the code point a glyph of its own. */
    hasGlyph(codePoint: number): boolean;
    /** A variable font (it has an `fvar` table): one file for every weight, so its default instance's widths are not bold's. */
    variable: boolean;
}

/**
 * The most a font's tables may unpack to. A real text font's tables are a few
 * MB at most; the cap keeps a tiny crafted WOFF or WOFF2 from inflating to
 * gigabytes before anything checks it.
 */
export const MAX_UNPACKED_FONT_BYTES = 64 * 1024 * 1024;

/** Unpacks compressed font data, refusing more than `expected` bytes and a stream that comes up short. */
function unpack(what: 'inflate' | 'brotli', data: Uint8Array, expected: number): Uint8Array {
    if (expected > MAX_UNPACKED_FONT_BYTES) throw new Error('font tables are implausibly large');
    let out: Buffer;
    try {
        out = what === 'inflate'
            ? zlib.inflateSync(data, { maxOutputLength: Math.max(expected, 1) })
            : zlib.brotliDecompressSync(data, { maxOutputLength: Math.max(expected, 1) });
    } catch (err) {
        throw new Error(`font data does not unpack to its declared size (${(err as Error).message})`);
    }
    if (out.length < expected) throw new Error('font file is truncated');
    return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

/** The container a font file is in, or null when it is none of the supported ones. */
export type FontContainer = 'truetype' | 'opentype' | 'collection' | 'woff' | 'woff2';

export function fontContainer(bytes: Uint8Array): FontContainer | null {
    if (bytes.length < 4) return null;
    const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (tag === '\x00\x01\x00\x00' || tag === 'true') return 'truetype';
    if (tag === 'OTTO') return 'opentype';
    if (tag === 'ttcf') return 'collection';
    if (tag === 'wOFF') return 'woff';
    if (tag === 'wOF2') return 'woff2';
    return null;
}

/** The CSS `format()` hint for a font file, for an embedded `@font-face`. */
export function cssFontFormat(bytes: Uint8Array): string | null {
    switch (fontContainer(bytes)) {
        case 'truetype':   return 'truetype';
        case 'opentype':   return 'opentype';
        case 'collection': return 'collection';
        case 'woff':       return 'woff';
        case 'woff2':      return 'woff2';
        default:           return null;
    }
}

/** The MIME type for a font file's data URI. */
export function fontMimeType(bytes: Uint8Array): string {
    switch (fontContainer(bytes)) {
        case 'opentype':   return 'font/otf';
        case 'collection': return 'font/collection';
        case 'woff':       return 'font/woff';
        case 'woff2':      return 'font/woff2';
        default:           return 'font/ttf';
    }
}

type Tables = Map<string, DataView>;

const view = (bytes: Uint8Array, offset = 0, length = bytes.length - offset): DataView => {
    if (offset < 0 || length < 0 || offset + length > bytes.length) throw new Error('font file is truncated');
    return new DataView(bytes.buffer, bytes.byteOffset + offset, length);
};

const tagAt = (v: DataView, at: number): string =>
    String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));

/** The tables of one sfnt whose directory starts at `offset`; table offsets count from the file's start. */
function sfntTables(bytes: Uint8Array, offset: number): Tables {
    const dir = view(bytes, offset, 12);
    const count = dir.getUint16(4);
    const records = view(bytes, offset + 12, count * 16);
    const tables: Tables = new Map();
    for (let i = 0; i < count; i++) {
        const r = i * 16;
        tables.set(tagAt(records, r), view(bytes, records.getUint32(r + 8), records.getUint32(r + 12)));
    }
    return tables;
}

function woffTables(bytes: Uint8Array): Tables {
    const header = view(bytes, 0, 44);
    const count = header.getUint16(12);
    const records = view(bytes, 44, count * 20);
    const tables: Tables = new Map();
    let unpacked = 0;
    for (let i = 0; i < count; i++) {
        const r = i * 20;
        const offset = records.getUint32(r + 4), compLength = records.getUint32(r + 8), origLength = records.getUint32(r + 12);
        const stored = bytes.subarray(offset, offset + compLength);
        if (stored.length !== compLength) throw new Error('font file is truncated');
        unpacked += origLength;
        if (unpacked > MAX_UNPACKED_FONT_BYTES) throw new Error('font tables are implausibly large');
        const data = compLength < origLength ? unpack('inflate', stored, origLength) : stored;
        tables.set(tagAt(records, r), view(data, 0, Math.min(origLength, data.length)));
    }
    return tables;
}

/** WOFF2's table tags by their index in the directory's flags byte (spec §5.1). */
const WOFF2_KNOWN_TAGS = [
    'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ',
    'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS',
    'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc',
    'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop',
    'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
];

/** The `hmtx` table WOFF2 stored transformed: a flags byte, then the advance widths. */
export const WOFF2_TRANSFORMED_HMTX = 'hmtx:transformed';

function woff2Tables(bytes: Uint8Array): Tables {
    const header = view(bytes, 0, 48);
    if (header.getUint32(4) === 0x74746366) throw new Error('WOFF2 font collections are not supported');
    const count = header.getUint16(12);
    const compressedLength = header.getUint32(20);

    let at = 48;
    const base128 = (): number => {
        let value = 0;
        for (let i = 0; i < 5; i++) {
            if (at >= bytes.length) throw new Error('font file is truncated');
            const b = bytes[at++];
            if (i === 0 && b === 0x80) throw new Error('invalid WOFF2 number');
            value = value * 128 + (b & 0x7f);
            if (!(b & 0x80)) return value;
        }
        throw new Error('invalid WOFF2 number');
    };

    const entries: Array<{ tag: string; length: number; transformed: boolean }> = [];
    for (let i = 0; i < count; i++) {
        if (at >= bytes.length) throw new Error('font file is truncated');
        const flags = bytes[at++];
        let tag: string;
        if ((flags & 0x3f) === 0x3f) { tag = tagAt(view(bytes, at, 4), 0); at += 4; }
        else {
            tag = WOFF2_KNOWN_TAGS[flags & 0x3f];
            if (!tag) throw new Error('invalid WOFF2 table tag');
        }
        const version = flags >> 6;
        const origLength = base128();
        // glyf and loca are transformed at version 0; every other table at any other version.
        const transformed = (tag === 'glyf' || tag === 'loca') ? version === 0 : version !== 0;
        const length = transformed ? base128() : origLength;
        entries.push({ tag, length, transformed });
    }

    const total = entries.reduce((sum, e) => sum + e.length, 0);
    const stream = unpack('brotli', bytes.subarray(at, at + compressedLength), total);
    const tables: Tables = new Map();
    let offset = 0;
    for (const { tag, length, transformed } of entries) {
        const data = view(stream, offset, length);
        tables.set(tag === 'hmtx' && transformed ? WOFF2_TRANSFORMED_HMTX : tag, data);
        offset += length;
    }
    return tables;
}

/** Finds one table or says which is missing. */
function need(tables: Tables, tag: string): DataView {
    const t = tables.get(tag);
    if (!t) throw new Error(`font has no '${tag}' table`);
    return t;
}

/** A code point → glyph id lookup from the best Unicode `cmap` subtable. */
function glyphLookup(cmap: DataView): (cp: number) => number {
    const count = cmap.getUint16(2);
    const candidates: Array<{ rank: number; offset: number }> = [];
    if (4 + count * 8 > cmap.byteLength) throw new Error('font file is truncated');
    for (let i = 0; i < count; i++) {
        const r = 4 + i * 8;
        const platform = cmap.getUint16(r), encoding = cmap.getUint16(r + 2), offset = cmap.getUint32(r + 4);
        if (offset + 16 > cmap.byteLength) continue;
        const format = cmap.getUint16(offset);
        const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
        if (!unicode) continue;
        if (format === 12) candidates.push({ rank: 0, offset });
        else if (format === 4) candidates.push({ rank: 1, offset });
    }
    candidates.sort((a, b) => a.rank - b.rank);
    const best = candidates[0];
    if (!best) throw new Error('font has no Unicode character map');

    // Every offset the lookups below read is checked here, once, so a lying
    // subtable fails the parse (and the caller falls back) instead of throwing
    // mid-layout.
    const at = best.offset;
    if (cmap.getUint16(at) === 12) {
        const groups = cmap.getUint32(at + 12);
        if (at + 16 + groups * 12 > cmap.byteLength) throw new Error('font character map is truncated');
        return cp => {
            let lo = 0, hi = groups - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1, g = at + 16 + mid * 12;
                const start = cmap.getUint32(g), end = cmap.getUint32(g + 4);
                if (cp < start) hi = mid - 1;
                else if (cp > end) lo = mid + 1;
                else return cmap.getUint32(g + 8) + (cp - start);
            }
            return 0;
        };
    }

    const segments = cmap.getUint16(at + 6) / 2;
    const ends = at + 14, starts = ends + segments * 2 + 2, deltas = starts + segments * 2, ranges = deltas + segments * 2;
    if (!Number.isInteger(segments) || ranges + segments * 2 > cmap.byteLength) throw new Error('font character map is truncated');
    return cp => {
        if (cp > 0xffff) return 0;
        for (let i = 0; i < segments; i++) {
            if (cmap.getUint16(ends + i * 2) < cp) continue;
            const start = cmap.getUint16(starts + i * 2);
            if (start > cp) return 0;
            const delta = cmap.getInt16(deltas + i * 2);
            const rangeAt = ranges + i * 2, range = cmap.getUint16(rangeAt);
            if (range === 0) return (cp + delta) & 0xffff;
            const glyphAt = rangeAt + range + (cp - start) * 2;
            if (glyphAt + 2 > cmap.byteLength) return 0;
            const glyph = cmap.getUint16(glyphAt);
            return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
        }
        return 0;
    };
}

function metricsFrom(tables: Tables): FontMetrics {
    const head = need(tables, 'head'), hhea = need(tables, 'hhea'), cmap = need(tables, 'cmap');
    const unitsPerEm = head.getUint16(18);
    if (!unitsPerEm) throw new Error('font has no units per em');
    const ascender = hhea.getInt16(4), descender = -hhea.getInt16(6);
    const longMetrics = hhea.getUint16(34);
    if (!longMetrics) throw new Error('font has no horizontal metrics');

    // A WOFF2-transformed hmtx keeps the advance widths whole, after one flags byte.
    const transformed = tables.get(WOFF2_TRANSFORMED_HMTX);
    const hmtx = transformed ?? need(tables, 'hmtx');
    const first = transformed ? 1 : 0, stride = transformed ? 2 : 4;
    // The last advance width read is the one at glyph `longMetrics - 1`.
    if (first + (longMetrics - 1) * stride + 2 > hmtx.byteLength) throw new Error('font file is truncated');

    const glyphOf = glyphLookup(cmap);
    const cache = new Map<number, number>();
    return {
        unitsPerEm, ascender, descender,
        variable: tables.has('fvar'),
        hasGlyph: (cp: number): boolean => glyphOf(cp) !== 0,
        advance(cp: number): number {
            let width = cache.get(cp);
            if (width === undefined) {
                const glyph = Math.min(glyphOf(cp), longMetrics - 1);
                width = hmtx.getUint16(first + glyph * stride);
                cache.set(cp, width);
            }
            return width;
        },
    };
}

/**
 * Reads a font file's layout metrics. `index` picks the face in a collection
 * (fontconfig reports it beside the file); other containers have one face.
 * Throws, saying what is wrong, on a file it cannot read.
 */
export function parseFontMetrics(bytes: Uint8Array, index = 0): FontMetrics {
    switch (fontContainer(bytes)) {
        case 'truetype':
        case 'opentype':
            return metricsFrom(sfntTables(bytes, 0));
        case 'collection': {
            const header = view(bytes, 0, 12);
            const faces = header.getUint32(8);
            if (index < 0 || index >= faces) throw new Error(`font collection has no face ${index}`);
            return metricsFrom(sfntTables(bytes, view(bytes, 12 + index * 4, 4).getUint32(0)));
        }
        case 'woff':  return metricsFrom(woffTables(bytes));
        case 'woff2': return metricsFrom(woff2Tables(bytes));
        default:      throw new Error('not a font file (TrueType, OpenType, WOFF or WOFF2)');
    }
}

/** Width in px of `text` set at `fontSize` px in the font `metrics` describes. */
export function textWidth(metrics: FontMetrics, text: string, fontSize: number): number {
    let units = 0;
    for (const ch of text) units += metrics.advance(ch.codePointAt(0)!);
    return units * fontSize / metrics.unitsPerEm;
}

/**
 * Tiny synthetic fonts for the font-metrics tests: just the tables layout reads
 * (`head`, `hhea`, `hmtx`, `cmap`), with widths chosen to be easy to add up.
 *
 * Not a test file itself: run-tests.js only runs `*.test.js`.
 */

import * as zlib from 'zlib';

export interface FixtureFont {
    unitsPerEm?: number;
    ascender?: number;
    /** Positive; stored negative, as fonts do. */
    descender?: number;
    /** Advance width of glyph 0, the missing glyph. */
    notdef?: number;
    /** Character → advance width. Glyph ids are assigned in order, from 1. */
    widths: Record<string, number>;
    /** Write the character map as format 12 (platform 3, encoding 10) instead of format 4. */
    format12?: boolean;
    /** Add an (empty) `fvar` table, as a variable font has. */
    variable?: boolean;
}

const u16 = (v: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff); return b; };
const i16 = (v: number): Buffer => { const b = Buffer.alloc(2); b.writeInt16BE(v); return b; };
const u32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };

/** The four tables, by tag. */
export function fixtureTables(font: FixtureFont): Map<string, Buffer> {
    const chars = Object.keys(font.widths).map(c => c.codePointAt(0)!);
    const glyphs = chars.length + 1;

    const head = Buffer.alloc(54);
    head.writeUInt16BE(font.unitsPerEm ?? 1000, 18);

    const hhea = Buffer.alloc(36);
    hhea.writeInt16BE(font.ascender ?? 800, 4);
    hhea.writeInt16BE(-(font.descender ?? 200), 6);
    hhea.writeUInt16BE(glyphs, 34);

    const hmtx = Buffer.concat([
        u16(font.notdef ?? 500), i16(0),
        ...Object.values(font.widths).flatMap(w => [u16(w), i16(0)]),
    ]);

    let subtable: Buffer;
    if (font.format12) {
        // Character maps are searched in code point order, so they are written in it.
        const groups = chars.map((cp, i) => ({ cp, glyph: i + 1 })).sort((a, b) => a.cp - b.cp)
            .map(({ cp, glyph }) => Buffer.concat([u32(cp), u32(cp), u32(glyph)]));
        const body = Buffer.concat(groups);
        subtable = Buffer.concat([u16(12), u16(0), u32(16 + body.length), u32(0), u32(groups.length), body]);
    } else {
        // One segment per character, mapped by idDelta, then the closing 0xFFFF segment.
        const segs = [
            ...chars.map((cp, i) => ({ start: cp, end: cp, delta: i + 1 - cp })).sort((a, b) => a.start - b.start),
            { start: 0xffff, end: 0xffff, delta: 1 },
        ];
        const n = segs.length;
        subtable = Buffer.concat([
            u16(4), u16(16 + n * 8), u16(0), u16(n * 2), u16(0), u16(0), u16(0),
            ...segs.map(s => u16(s.end)), u16(0),
            ...segs.map(s => u16(s.start)),
            ...segs.map(s => u16(s.delta)),
            ...segs.map(() => u16(0)),
        ]);
    }
    const cmap = Buffer.concat([u16(0), u16(1), u16(3), u16(font.format12 ? 10 : 1), u32(12), subtable]);

    const tables = new Map([['cmap', cmap], ['head', head], ['hhea', hhea], ['hmtx', hmtx]]);
    if (font.variable) tables.set('fvar', Buffer.alloc(16));
    return tables;
}

const pad4 = (b: Buffer): Buffer => b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]) : b;

/** A TrueType file. `base` is where it will sit inside a larger file (a collection). */
export function sfnt(font: FixtureFont, base = 0): Buffer {
    return sfntFrom(fixtureTables(font), base);
}

/** A TrueType file of the given tables, for a test that edits one first. */
export function sfntFrom(tableMap: Map<string, Buffer>, base = 0): Buffer {
    const tables = [...tableMap];
    const headerLength = 12 + tables.length * 16;
    const records: Buffer[] = [];
    const bodies: Buffer[] = [];
    let offset = base + headerLength;
    for (const [tag, data] of tables) {
        records.push(Buffer.concat([Buffer.from(tag, 'latin1'), u32(0), u32(offset), u32(data.length)]));
        const padded = pad4(data);
        bodies.push(padded);
        offset += padded.length;
    }
    return Buffer.concat([u32(0x00010000), u16(tables.length), u16(0), u16(0), u16(0), ...records, ...bodies]);
}

/** The same font as WOFF, every table deflated. */
export function woff(font: FixtureFont): Buffer {
    const tables = [...fixtureTables(font)];
    const dir: Buffer[] = [];
    const bodies: Buffer[] = [];
    let offset = 44 + tables.length * 20;
    for (const [tag, data] of tables) {
        const deflated = zlib.deflateSync(data);
        const stored = deflated.length < data.length ? deflated : data;
        dir.push(Buffer.concat([Buffer.from(tag, 'latin1'), u32(offset), u32(stored.length), u32(data.length), u32(0)]));
        const padded = pad4(stored);
        bodies.push(padded);
        offset += padded.length;
    }
    const header = Buffer.alloc(44);
    header.write('wOFF', 0, 'latin1');
    header.writeUInt32BE(0x00010000, 4);
    header.writeUInt32BE(offset, 8);
    header.writeUInt16BE(tables.length, 12);
    return Buffer.concat([header, ...dir, ...bodies]);
}

/** A collection of the given fonts, in order. */
export function ttc(fonts: FixtureFont[]): Buffer {
    const headerLength = 12 + fonts.length * 4;
    const parts: Buffer[] = [];
    const offsets: number[] = [];
    let offset = headerLength;
    for (const font of fonts) {
        offsets.push(offset);
        const part = sfnt(font, offset);
        parts.push(part);
        offset += part.length;
    }
    return Buffer.concat([Buffer.from('ttcf', 'latin1'), u32(0x00010000), u32(fonts.length), ...offsets.map(u32), ...parts]);
}

/** WOFF2's variable-length number. */
const base128 = (v: number): Buffer => {
    const bytes = [v & 0x7f];
    for (v = Math.floor(v / 128); v > 0; v = Math.floor(v / 128)) bytes.unshift((v & 0x7f) | 0x80);
    return Buffer.from(bytes);
};

const WOFF2_TAG_INDEX: Record<string, number> = { cmap: 0, head: 1, hhea: 2, hmtx: 3, fvar: 47 };

/**
 * The same font as WOFF2, its tables in one brotli stream. `transformHmtx`
 * stores `hmtx` transformed (spec §5.4): a flags byte saying both side-bearing
 * arrays are left out, then the advance widths alone.
 *
 * `declare` overrides the lengths the directory claims, for a test that lies.
 */
export function woff2(font: FixtureFont, opts: { transformHmtx?: boolean; declare?: Partial<Record<string, number>>; stream?: Buffer } = {}): Buffer {
    const dir: Buffer[] = [];
    const bodies: Buffer[] = [];
    for (const [tag, data] of fixtureTables(font)) {
        let body = data;
        const transformed = tag === 'hmtx' && !!opts.transformHmtx;
        if (transformed) {
            const advances: Buffer[] = [];
            for (let i = 0; i < data.length; i += 4) advances.push(data.subarray(i, i + 2));
            body = Buffer.concat([Buffer.from([0x03]), ...advances]);
        }
        const declared = opts.declare?.[tag] ?? body.length;
        const flags = (transformed ? 1 << 6 : 0) | WOFF2_TAG_INDEX[tag];
        dir.push(Buffer.concat([Buffer.from([flags]), base128(data.length), ...(transformed ? [base128(declared)] : [])]));
        if (!transformed && opts.declare?.[tag] !== undefined) {
            // An untransformed table's one length is its original length.
            dir[dir.length - 1] = Buffer.concat([Buffer.from([flags]), base128(declared)]);
        }
        bodies.push(body);
    }
    const stream = opts.stream ?? zlib.brotliCompressSync(Buffer.concat(bodies));
    const header = Buffer.alloc(48);
    header.write('wOF2', 0, 'latin1');
    header.writeUInt32BE(0x00010000, 4);
    header.writeUInt16BE(dir.length, 12);
    header.writeUInt32BE(stream.length, 20);
    const file = Buffer.concat([header, ...dir, stream]);
    file.writeUInt32BE(file.length, 8);
    return file;
}

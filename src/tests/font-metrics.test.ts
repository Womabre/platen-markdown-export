import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { cssFontFormat, fontContainer, fontMimeType, MAX_UNPACKED_FONT_BYTES, parseFontMetrics, textWidth } from '../font-metrics';
import { FONT_DIR } from '../infographic-fonts';
import { fixtureTables, sfnt, sfntFrom, ttc, woff, woff2, type FixtureFont } from './font-fixture';

const font: FixtureFont = { unitsPerEm: 1000, ascender: 800, descender: 200, notdef: 500, widths: { A: 600, ' ': 250, B: 700 } };

describe('parseFontMetrics', () => {
    it('reads units per em, ascender and descender from a TrueType file', () => {
        const m = parseFontMetrics(sfnt(font));
        assert.equal(m.unitsPerEm, 1000);
        assert.equal(m.ascender, 800);
        assert.equal(m.descender, 200, 'positive, although the table stores it negative');
    });

    it('maps characters to their advance widths', () => {
        const m = parseFontMetrics(sfnt(font));
        assert.equal(m.advance('A'.codePointAt(0)!), 600);
        assert.equal(m.advance(' '.codePointAt(0)!), 250);
        assert.equal(m.advance('B'.codePointAt(0)!), 700);
    });

    it('gives an unmapped character the missing glyph\'s width', () => {
        assert.equal(parseFontMetrics(sfnt(font)).advance('Z'.codePointAt(0)!), 500);
        assert.equal(parseFontMetrics(sfnt(font)).advance(0x1f600), 500, 'beyond the BMP too');
    });

    it('reads a format 12 character map', () => {
        const m = parseFontMetrics(sfnt({ ...font, format12: true }));
        assert.equal(m.advance('B'.codePointAt(0)!), 700);
        assert.equal(m.advance('Z'.codePointAt(0)!), 500);
    });

    it('reads WOFF, inflating its tables', () => {
        const m = parseFontMetrics(woff(font));
        assert.equal(m.advance('A'.codePointAt(0)!), 600);
        assert.equal(m.ascender, 800);
    });

    it('reads the requested face of a collection', () => {
        const file = ttc([font, { ...font, widths: { A: 900 } }]);
        assert.equal(parseFontMetrics(file, 0).advance('A'.codePointAt(0)!), 600);
        assert.equal(parseFontMetrics(file, 1).advance('A'.codePointAt(0)!), 900);
        assert.throws(() => parseFontMetrics(file, 2), /no face 2/);
    });

    it('reads WOFF2 — the bundled hand-drawn font — and agrees with its measury metrics', async () => {
        const m = parseFontMetrics(fs.readFileSync(path.join(FONT_DIR, '851tegakizatsu-Regular-latin.woff2')));
        const measury = await import('measury');
        measury.registerFont((await import('measury/fonts/851tegakizatsu-Regular')).default);
        const text = 'Naadloze uitwisseling 1.2 · 14 uur';
        const expected = measury.measureText(text, { fontFamily: '851tegakizatsu', fontSize: 16 }).width;
        assert.ok(Math.abs(textWidth(m, text, 16) - expected) < 0.5, `${textWidth(m, text, 16)} vs ${expected}`);
    });

    it('reads WOFF2 with a transformed hmtx, its advances after one flags byte', () => {
        const m = parseFontMetrics(woff2(font, { transformHmtx: true }));
        assert.equal(m.advance('A'.codePointAt(0)!), 600);
        assert.equal(m.advance('B'.codePointAt(0)!), 700);
        assert.equal(m.advance('Z'.codePointAt(0)!), 500);
        assert.equal(parseFontMetrics(woff2(font)).advance('B'.codePointAt(0)!), 700, 'and untransformed');
    });

    it('says whether a character has a glyph, and whether the font is variable', () => {
        const m = parseFontMetrics(sfnt(font));
        assert.ok(m.hasGlyph('A'.codePointAt(0)!));
        assert.ok(!m.hasGlyph('a'.codePointAt(0)!));
        assert.equal(m.variable, false);
        assert.equal(parseFontMetrics(sfnt({ ...font, variable: true })).variable, true);
    });

    it('refuses what is not a font, and a truncated one, saying so', () => {
        assert.throws(() => parseFontMetrics(Buffer.from('<svg/>')), /not a font file/);
        assert.throws(() => parseFontMetrics(sfnt(font).subarray(0, 40)), /truncated/);
    });
});

describe('parseFontMetrics on hostile files', () => {
    // 4 MB of zeros packs to a few KB: the shape of a decompression bomb.
    const zeros = Buffer.alloc(4 * 1024 * 1024);

    it('refuses a WOFF2 stream that unpacks to more than its tables declare', () => {
        const bomb = woff2(font, { stream: zlib.brotliCompressSync(zeros) });
        assert.ok(bomb.length < 64 * 1024);
        assert.throws(() => parseFontMetrics(bomb), /does not unpack to its declared size/);
    });

    it('refuses a WOFF2 whose tables declare more than the cap, before unpacking', () => {
        assert.throws(() => parseFontMetrics(woff2(font, { declare: { hmtx: MAX_UNPACKED_FONT_BYTES + 1 } })), /implausibly large/);
    });

    it('refuses a WOFF2 stream that comes up short of what its tables declare', () => {
        assert.throws(() => parseFontMetrics(woff2(font, { declare: { hmtx: 4096 } })), /truncated/);
    });

    it('refuses a WOFF table that inflates past its original length', () => {
        const file = woff(font);
        // Point the cmap entry (the first) at a deflated 4 MB that claims to be a
        // few KB: WOFF inflates a table only when it is shorter than its original.
        const packed = zlib.deflateSync(zeros);
        const patched = Buffer.concat([file, packed]);
        patched.writeUInt32BE(file.length, 44 + 4);
        patched.writeUInt32BE(packed.length, 44 + 8);
        patched.writeUInt32BE(packed.length + 100, 44 + 12);
        assert.throws(() => parseFontMetrics(patched), /does not unpack to its declared size/);
        patched.writeUInt32BE(MAX_UNPACKED_FONT_BYTES + 1, 44 + 12);
        assert.throws(() => parseFontMetrics(patched), /implausibly large/);
    });

    const withCmap = (f: FixtureFont, edit: (cmap: Buffer) => void): Buffer => {
        const tables = fixtureTables(f);
        const cmap = Buffer.from(tables.get('cmap')!);
        edit(cmap);
        tables.set('cmap', cmap);
        return sfntFrom(tables);
    };

    it('refuses, at parse time, a format 12 map that claims more groups than it holds', () => {
        // Subtable at 12; numGroups at 12 + 12.
        const file = withCmap({ ...font, format12: true }, c => c.writeUInt32BE(100_000, 24));
        assert.throws(() => parseFontMetrics(file), /character map is truncated/);
    });

    it('refuses, at parse time, a format 4 map that claims more segments than it holds', () => {
        // Subtable at 12; segCountX2 at 12 + 6.
        const file = withCmap(font, c => c.writeUInt16BE(2000, 18));
        assert.throws(() => parseFontMetrics(file), /character map is truncated/);
    });

    it('gives a glyph index pointing past the map the missing glyph, without throwing', () => {
        // Point segment 0's idRangeOffset far past the table.
        const file = withCmap({ widths: { A: 600 } }, c => {
            const segments = c.readUInt16BE(18) / 2;
            const ranges = 12 + 14 + segments * 2 + 2 + segments * 2 * 2;
            c.writeUInt16BE(0x7ff0, ranges);
        });
        const m = parseFontMetrics(file);
        assert.equal(m.advance('A'.codePointAt(0)!), 500);
    });
});

describe('textWidth', () => {
    it('adds the advances and scales them to the font size', () => {
        const m = parseFontMetrics(sfnt(font));
        // A + space + B = 1550 units of 1000, at 20 px.
        assert.equal(textWidth(m, 'A B', 20), 31);
    });

    it('counts a character outside the BMP once', () => {
        const m = parseFontMetrics(sfnt(font));
        assert.equal(textWidth(m, '😀', 10), 5);
    });
});

describe('fontContainer, cssFontFormat and fontMimeType', () => {
    it('recognise each container by its signature', () => {
        assert.equal(fontContainer(sfnt(font)), 'truetype');
        assert.equal(fontContainer(woff(font)), 'woff');
        assert.equal(fontContainer(ttc([font])), 'collection');
        assert.equal(fontContainer(Buffer.from('OTTO....')), 'opentype');
        assert.equal(fontContainer(Buffer.from('wOF2....')), 'woff2');
        assert.equal(fontContainer(Buffer.from('nope')), null);
    });

    it('name the format and MIME type an @font-face needs', () => {
        assert.equal(cssFontFormat(sfnt(font)), 'truetype');
        assert.equal(fontMimeType(sfnt(font)), 'font/ttf');
        assert.equal(cssFontFormat(woff(font)), 'woff');
        assert.equal(fontMimeType(woff(font)), 'font/woff');
        assert.equal(cssFontFormat(Buffer.from('nope')), null);
    });
});

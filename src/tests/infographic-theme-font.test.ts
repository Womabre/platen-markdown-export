import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseFontStack, parseFontFaces, splitDeclarations, remoteImportUrls, pickFace, resolveInfographicFont,
    infographicTextFont, infographicFontFaceCss, setsBoldText, parseUnicodeRange, cssStringBody, isGenericFamily,
    type FontFaceRule, type InfographicFontFace, type ThemeFontIo, type ThemeFontSources,
} from '../infographic-theme-font';
import { dataUrlBytes, parseFcMatch } from '../infographic';
import { sfnt, type FixtureFont } from './font-fixture';

const regularFont: FixtureFont = { widths: { A: 600, a: 500, ' ': 250 } };
const boldFont: FixtureFont = { widths: { A: 700, a: 560, ' ': 250 } };
const regularBytes = new Uint8Array(sfnt(regularFont));
const boldBytes = new Uint8Array(sfnt(boldFont));

describe('parseFontStack', () => {
    it('splits a stack into unquoted family names, in order', () => {
        assert.deepEqual(
            parseFontStack(`"Source Sans 3", Aptos, 'Helvetica Neue',  sans-serif`),
            ['Source Sans 3', 'Aptos', 'Helvetica Neue', 'sans-serif'],
        );
    });

    it('keeps a comma inside quotes, and collapses spaces in an unquoted name', () => {
        assert.deepEqual(parseFontStack(`"Odd, Name", Times   New Roman`), ['Odd, Name', 'Times New Roman']);
    });

    it('is empty for an empty value', () => {
        assert.deepEqual(parseFontStack(''), []);
    });
});

describe('parseFontFaces', () => {
    const css = `
        /* @font-face { font-family: Commented; src: url(x.ttf); } */
        @font-face {
          font-family: 'Source Sans 3';
          font-style: normal;
          font-weight: 400;
          src: local('Source Sans 3'), url(https://fonts.example/ss3-400.ttf) format('truetype');
        }
        @font-face { font-family: "Var"; font-weight: 200 900; src: url("fonts/var.woff2") format("woff2"); }
        @font-face { font-family: Bold; font-weight: bold; font-style: italic; src: url(data:font/ttf;base64,AAAA); }
        @font-face { font-family: NoSource; }`;

    it('reads family, style, weight and every url() source, skipping comments and local()', () => {
        const rules = parseFontFaces(css, 'https://css.example/dir/sheet.css');
        assert.deepEqual(rules.map(r => r.family), ['Source Sans 3', 'Var', 'Bold']);
        assert.deepEqual(rules[0], { family: 'Source Sans 3', style: 'normal', weight: [400, 400], urls: ['https://fonts.example/ss3-400.ttf'] });
        assert.deepEqual(rules[1].weight, [200, 900], 'a variable font\'s range');
        assert.deepEqual(rules[1].urls, ['https://css.example/dir/fonts/var.woff2'], 'resolved against the stylesheet');
        assert.deepEqual(rules[2], { family: 'Bold', style: 'italic', weight: [700, 700], urls: ['data:font/ttf;base64,AAAA'] });
    });

    it('drops a relative url when there is nothing to resolve it against', () => {
        assert.deepEqual(parseFontFaces(`@font-face{font-family:X;src:url(x.ttf)}`), []);
    });
});

describe('parseUnicodeRange', () => {
    it('reads single points, ranges and wildcards, and skips what it cannot read', () => {
        assert.deepEqual(parseUnicodeRange('U+0000-00FF, U+0131,u+02??, junk'), [[0, 0xff], [0x131, 0x131], [0x200, 0x2ff]]);
    });

    it('is what parseFontFaces records for a face', () => {
        const [face] = parseFontFaces('@font-face{font-family:S;src:url(https://x/s.woff2);unicode-range:U+0400-045F}');
        assert.deepEqual(face.ranges, [[0x400, 0x45f]]);
        assert.equal(parseFontFaces('@font-face{font-family:S;src:url(https://x/s.woff2)}')[0].ranges, undefined);
    });
});

describe('isGenericFamily', () => {
    it('knows the CSS generics, but not browser-only system names, which WeasyPrint skips past', () => {
        assert.ok(isGenericFamily('Sans-Serif'));
        assert.ok(isGenericFamily('system-ui'));
        assert.ok(!isGenericFamily('-apple-system'));
        assert.ok(!isGenericFamily('BlinkMacSystemFont'));
    });
});

describe('splitDeclarations', () => {
    it('splits at semicolons, but not inside url() or quotes', () => {
        assert.deepEqual(
            splitDeclarations(`font-family: "a;b"; src: url(data:font/ttf;base64,AA) format('x;y'); font-weight: 400`),
            ['font-family: "a;b"', ` src: url(data:font/ttf;base64,AA) format('x;y')`, ' font-weight: 400'],
        );
    });
});

describe('remoteImportUrls', () => {
    it('lists http(s) imports in both spellings, resolved, and skips local ones', () => {
        const css = `@import url("https://fonts.googleapis.com/css2?family=Source+Sans+3");
                     @import 'more.css';
                     @import url(./local.css);
                     /* @import url("https://commented.example/x.css"); */`;
        assert.deepEqual(remoteImportUrls(css), ['https://fonts.googleapis.com/css2?family=Source+Sans+3']);
        assert.deepEqual(remoteImportUrls(`@import 'more.css';`, 'https://css.example/a/b.css'), ['https://css.example/a/more.css']);
    });
});

describe('pickFace', () => {
    const rule = (family: string, weight: number | [number, number], style = 'normal'): FontFaceRule =>
        ({ family, style, weight: Array.isArray(weight) ? weight : [weight, weight], urls: [`${family}-${weight}`] });
    const rules = [rule('F', 300), rule('F', 400, 'italic'), rule('F', 500), rule('F', 600), rule('F', 800), rule('G', 300)];

    it('takes 400 for regular, else 500, else lighter, before anything heavier', () => {
        assert.equal(pickFace([rule('F', 400), ...rules], 'f', false)?.weight[0], 400, 'family matched case-insensitively');
        assert.equal(pickFace(rules, 'F', false)?.weight[0], 500);
        assert.equal(pickFace([rule('F', 300), rule('F', 600)], 'F', false)?.weight[0], 300);
        assert.equal(pickFace([rule('F', 600)], 'F', false)?.weight[0], 600, 'heavier only when nothing else');
        assert.equal(pickFace([rule('F', 300), rule('F', 450), rule('F', 500)], 'F', false)?.weight[0], 450, 'up to 500, lightest first, before lighter faces');
    });

    it('takes only a face whose unicode-range covers Latin letters', () => {
        const cyrillic = { ...rule('S', 400), ranges: parseUnicodeRange('U+0301, U+0400-045F'), urls: ['cyrillic'] };
        const latin = { ...rule('S', 400), ranges: parseUnicodeRange('U+0000-00FF, U+0131'), urls: ['latin'] };
        assert.deepEqual(pickFace([cyrillic, latin], 'S', false)?.urls, ['latin']);
        assert.equal(pickFace([cyrillic], 'S', false), null);
    });

    it('takes 700 or the nearest heavier for bold, else the nearest lighter of at least 600', () => {
        assert.equal(pickFace(rules, 'F', true)?.weight[0], 800);
        assert.equal(pickFace([rule('F', 400), rule('F', 600)], 'F', true)?.weight[0], 600);
        assert.equal(pickFace([rule('F', 400), rule('F', 500)], 'F', true), null, 'bold is then synthesised');
    });

    it('matches a weight range, and ignores italic faces', () => {
        assert.deepEqual(pickFace([rule('V', [200, 900])], 'V', true)?.weight, [200, 900]);
        assert.equal(pickFace([rule('I', 400, 'italic')], 'I', false), null);
        assert.equal(pickFace(rules, 'Nope', false), null);
    });
});

/** I/O that serves fixed stylesheets, font files and installed fonts, and records what was asked. */
function fakeIo(opts: {
    css?: Record<string, string>;
    files?: Record<string, Uint8Array>;
    installed?: Record<string, { regular?: InfographicFontFace; bold?: InfographicFontFace }>;
}): ThemeFontIo & { fetched: string[]; asked: string[]; notes: string[] } {
    const fetched: string[] = [], asked: string[] = [], notes: string[] = [];
    return {
        fetched, asked, notes,
        fetchText: async url => {
            fetched.push(url);
            const css = opts.css?.[url];
            if (css === undefined) throw new Error('404');
            return css;
        },
        fetchBytes: async url => {
            fetched.push(url);
            if (url.startsWith('data:')) return dataUrlBytes(url);
            const bytes = opts.files?.[url];
            if (!bytes) throw new Error('404');
            return bytes;
        },
        installedFont: async (family, bold) => {
            asked.push(`${family}${bold ? ':bold' : ''}`);
            return opts.installed?.[family]?.[bold ? 'bold' : 'regular'] ?? null;
        },
        note: message => { notes.push(message); },
    };
}

const sources = (over: Partial<ThemeFontSources>): ThemeFontSources =>
    ({ fontStack: '', stylesheetCss: null, fonts: [], ...over });

describe('resolveInfographicFont', () => {
    const googleCss = `
        @font-face { font-family: 'Source Sans 3'; font-weight: 400; src: url(https://g.example/r.ttf) format('truetype'); }
        @font-face { font-family: 'Source Sans 3'; font-weight: 600; src: url(https://g.example/b.ttf) format('truetype'); }`;

    it('finds a web font through the stylesheet\'s @import, with its bold face, to embed', async () => {
        const io = fakeIo({ css: { 'https://g.example/css': googleCss }, files: { 'https://g.example/r.ttf': regularBytes, 'https://g.example/b.ttf': boldBytes } });
        const font = await resolveInfographicFont(sources({
            fontStack: '"Source Sans 3", Aptos, sans-serif',
            stylesheetCss: '@import url("https://g.example/css"); body { color: red }',
        }), io);
        assert.equal(font?.family, 'Source Sans 3');
        assert.equal(font?.embed, true);
        assert.equal(font?.regular.bytes, regularBytes);
        assert.equal(font?.bold?.bytes, boldBytes);
        assert.deepEqual(io.asked, [], 'a declared family is never looked up as installed');
    });

    it('finds a web font in the style\'s fontImport and in the manifest\'s fonts', async () => {
        const viaImport = fakeIo({ css: { 'https://g.example/css': googleCss }, files: { 'https://g.example/r.ttf': regularBytes } });
        assert.equal((await resolveInfographicFont(sources({ fontStack: 'Source Sans 3', fontImport: 'https://g.example/css' }), viaImport))?.family, 'Source Sans 3');
        assert.equal((await resolveInfographicFont(sources({ fontStack: 'Source Sans 3', fontImport: 'https://g.example/css' }), viaImport))?.bold, undefined,
            'a bold face that cannot be fetched leaves bold synthesised');

        const viaManifest = fakeIo({ files: { 'https://k.example/f.woff2': regularBytes } });
        const font = await resolveInfographicFont(sources({
            fontStack: 'brand', fonts: [{ family: 'brand', url: 'https://k.example/f.woff2', weight: 400 }],
        }), viaManifest);
        assert.equal(font?.family, 'brand');
    });

    it('reads an @font-face the local stylesheet already inlined as a data: URL', async () => {
        const css = `@font-face{font-family:Local;src:url(data:font/ttf;base64,${Buffer.from(regularBytes).toString('base64')})}`;
        const font = await resolveInfographicFont(sources({ fontStack: 'Local', stylesheetCss: css }), fakeIo({}));
        assert.deepEqual(font?.regular.bytes, regularBytes);
    });

    it('falls to an installed font, referenced by name and never embedded', async () => {
        const io = fakeIo({ installed: { 'Helvetica Neue': { regular: { bytes: regularBytes, index: 0 }, bold: { bytes: boldBytes, index: 0 } } } });
        const font = await resolveInfographicFont(sources({ fontStack: '"Helvetica Neue", Arial, sans-serif' }), io);
        assert.equal(font?.family, 'Helvetica Neue');
        assert.equal(font?.embed, false);
        assert.ok(font?.bold);
        assert.deepEqual(io.fetched, [], 'nothing fetched: the theme declares no stylesheet');
    });

    it('takes the first family in the stack that resolves, as WeasyPrint does', async () => {
        const io = fakeIo({ installed: { Second: { regular: { bytes: regularBytes, index: 0 } } } });
        const font = await resolveInfographicFont(sources({ fontStack: 'First, Second, Third' }), io);
        assert.equal(font?.family, 'Second');
        assert.deepEqual(io.asked, ['First', 'Second', 'Second:bold']);
    });

    it('stops at a generic family: the text stays in Arial', async () => {
        const io = fakeIo({ installed: { Later: { regular: { bytes: regularBytes, index: 0 } } } });
        assert.equal(await resolveInfographicFont(sources({ fontStack: 'Missing, sans-serif, Later' }), io), null);
        assert.equal(await resolveInfographicFont(sources({ fontStack: '' }), io), null);
    });

    it('passes over a font file it cannot read, and says why', async () => {
        const io = fakeIo({
            css: { 'https://g.example/css': googleCss },
            files: { 'https://g.example/r.ttf': new Uint8Array(Buffer.from('<html>blocked</html>')) },
            installed: { Fallback: { regular: { bytes: regularBytes, index: 0 } } },
        });
        const font = await resolveInfographicFont(sources({
            fontStack: '"Source Sans 3", Fallback', stylesheetCss: '@import url(https://g.example/css);',
        }), io);
        assert.equal(font?.family, 'Fallback');
        assert.match(io.notes.join('\n'), /font file for "Source Sans 3" not usable \(not a font file/);
    });

    it('survives an unreachable stylesheet, saying so', async () => {
        const io = fakeIo({});
        assert.equal(await resolveInfographicFont(sources({ fontStack: 'X', stylesheetCss: '@import url(https://down.example/css);' }), io), null);
        assert.match(io.notes.join('\n'), /could not fetch https:\/\/down\.example\/css/);
    });
});

describe('resolveInfographicFont, awkward fonts', () => {
    it('goes past -apple-system to the next family in the stack', async () => {
        const io = fakeIo({ installed: { Inter: { regular: { bytes: regularBytes, index: 0 } } } });
        const font = await resolveInfographicFont(sources({ fontStack: '-apple-system, BlinkMacSystemFont, Inter, sans-serif' }), io);
        assert.equal(font?.family, 'Inter');
    });

    it('leaves bold to synthesis for a variable web font: one rule for every weight', async () => {
        const css = '@font-face{font-family:V;font-weight:100 900;src:url(https://v/v.ttf)}';
        const io = fakeIo({ files: { 'https://v/v.ttf': regularBytes } });
        const font = await resolveInfographicFont(sources({ fontStack: 'V', stylesheetCss: css }), io);
        assert.equal(font?.embed, true);
        assert.equal(font?.bold, undefined);
        assert.equal(io.fetched.filter(u => u === 'https://v/v.ttf').length, 1, 'fetched and embedded once, not twice');
    });

    it('leaves bold to synthesis when the bold face is a variable font file', async () => {
        const variableBold = new Uint8Array(sfnt({ ...boldFont, variable: true }));
        const css = `@font-face{font-family:V;font-weight:400;src:url(https://v/r.ttf)}
                     @font-face{font-family:V;font-weight:700;src:url(https://v/b.ttf)}`;
        const web = await resolveInfographicFont(sources({ fontStack: 'V', stylesheetCss: css }),
            fakeIo({ files: { 'https://v/r.ttf': regularBytes, 'https://v/b.ttf': variableBold } }));
        assert.equal(web?.bold, undefined);
        const installed = await resolveInfographicFont(sources({ fontStack: 'V' }),
            fakeIo({ installed: { V: { regular: { bytes: regularBytes, index: 0 }, bold: { bytes: variableBold, index: 0 } } } }));
        assert.equal(installed?.bold, undefined);
        const same = await resolveInfographicFont(sources({ fontStack: 'V' }),
            fakeIo({ installed: { V: { regular: { bytes: regularBytes, index: 0 }, bold: { bytes: regularBytes, index: 0 } } } }));
        assert.equal(same?.bold, undefined, 'the regular face handed back for bold is no bold face');
    });

    it('passes over a face with no Latin letters, saying so', async () => {
        const noLatin = new Uint8Array(sfnt({ widths: { 'Ж': 600 } }));
        const io = fakeIo({ installed: { Cyr: { regular: { bytes: noLatin, index: 0 } } } });
        assert.equal(await resolveInfographicFont(sources({ fontStack: 'Cyr, sans-serif' }), io), null);
        assert.match(io.notes.join('\n'), /no Latin letters/);
    });

    it('reads a stylesheet given as a function only when a declared face is needed', async () => {
        let reads = 0;
        const stylesheetCss = (): string => { reads++; return ''; };
        const io = fakeIo({ installed: { First: { regular: { bytes: regularBytes, index: 0 } } } });
        await resolveInfographicFont(sources({ fontStack: 'First', stylesheetCss }), io);
        assert.equal(reads, 1, 'the stack reached First, which needed the declared faces');
        await resolveInfographicFont(sources({ fontStack: 'sans-serif', stylesheetCss }), io);
        assert.equal(reads, 1, 'a generic family needs none');
    });
});

describe('infographicTextFont', () => {
    it('measures in the font, bold in its bold face, with its own ascender and descender', () => {
        const text = infographicTextFont({ family: 'F', embed: true, regular: { bytes: regularBytes, index: 0 }, bold: { bytes: boldBytes, index: 0 } });
        assert.equal(text.measure('AA', 10), 12);
        assert.equal(text.measureBold?.('AA', 10), 14);
        assert.equal(text.ascent, 0.8);
        assert.equal(text.descent, 0.2);
    });

    it('has no bold measure without a bold face', () => {
        assert.equal(infographicTextFont({ family: 'F', embed: true, regular: { bytes: regularBytes, index: 0 } }).measureBold, undefined);
    });
});

describe('infographicFontFaceCss', () => {
    const font = { family: 'Source "Sans"', embed: true, regular: { bytes: regularBytes, index: 0 }, bold: { bytes: boldBytes, index: 0 } };

    it('embeds the regular face at 400, and the bold face at 700 only when bold text is set', () => {
        const without = infographicFontFaceCss(font, false);
        assert.equal((without.match(/@font-face/g) ?? []).length, 1);
        assert.match(without, /^@font-face\{font-family:"Source \\"Sans\\"";src:url\(data:font\/ttf;base64,[A-Za-z0-9+/=]+\) format\("truetype"\);font-weight:400;font-style:normal;\}$/);
        const withBold = infographicFontFaceCss(font, true);
        assert.equal((withBold.match(/@font-face/g) ?? []).length, 2);
        assert.match(withBold, /font-weight:700;/);
    });

    it('escapes a family name so it can sit in an SVG <style>', () => {
        assert.equal(cssStringBody('A & <B> "C"'), 'A \\26  \\3c B\\3e  \\"C\\"');
        const css = infographicFontFaceCss({ ...font, family: 'A&<B' }, false);
        assert.ok(!/[&<]/.test(css), css.slice(0, 80));
    });

    it('embeds nothing for an installed font', () => {
        assert.equal(infographicFontFaceCss({ ...font, embed: false }, true), '');
    });
});

describe('setsBoldText', () => {
    it('spots bold and heavy weights in the library\'s spans, not medium', () => {
        assert.ok(setsBoldText('<span style="font-weight: bold">'));
        assert.ok(setsBoldText('<span style="font-weight:700;">'));
        assert.ok(!setsBoldText('<span style="font-weight: medium">'));
        assert.ok(!setsBoldText('<span style="font-weight:500">'));
    });

    it('spots the attribute form too', () => {
        assert.ok(setsBoldText('<text font-weight="bold">'));
        assert.ok(setsBoldText("<text font-weight='700'>"));
        assert.ok(!setsBoldText('<text font-weight="400">'));
    });
});

describe('parseFcMatch', () => {
    it('accepts the file only when fontconfig found the family asked for', () => {
        assert.deepEqual(parseFcMatch('Helvetica Neue\t/S/HelveticaNeue.ttc\t1\t80', 'helvetica neue', false), { file: '/S/HelveticaNeue.ttc', index: 1 });
        assert.deepEqual(parseFcMatch('Source Sans Pro,Source Sans Pro Regular\t/L/ss.ttf\t0\t80', 'Source Sans Pro Regular', false), { file: '/L/ss.ttf', index: 0 });
        assert.equal(parseFcMatch('Noto Sans\t/L/NotoSans.ttf\t0\t80', 'Source Sans 3', false), null, 'a substitute is not the font');
    });

    it('accepts a bold request only for a semibold or heavier face', () => {
        assert.ok(parseFcMatch('F\t/f-bold.ttf\t0\t200', 'F', true));
        assert.ok(parseFcMatch('F\t/f-semi.ttf\t0\t180', 'F', true));
        assert.equal(parseFcMatch('F\t/f.ttf\t0\t80', 'F', true), null);
    });

    it('reads a variable named instance as its face, and refuses one for bold', () => {
        assert.deepEqual(parseFcMatch('F\t/f.ttf\t196608\t80', 'F', false), { file: '/f.ttf', index: 0 });
        assert.equal(parseFcMatch('F\t/f.ttf\t458752\t200', 'F', true), null);
    });
});

describe('dataUrlBytes', () => {
    it('decodes base64 and percent-encoded data: URLs', () => {
        assert.deepEqual([...dataUrlBytes('data:font/ttf;base64,AAEC')], [0, 1, 2]);
        assert.deepEqual([...dataUrlBytes('data:text/plain,a%20b')], [97, 32, 98]);
        assert.throws(() => dataUrlBytes('data:nocomma'), /malformed/);
    });
});

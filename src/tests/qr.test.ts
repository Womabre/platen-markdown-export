import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { main, renderDiagramsAndImages } from '../index';
import { convertMarkdownToHtml } from '../markdown';
import { setQuiet, resetWarnings, warningCount } from '../logger';

/**
 * ```` ```qr ```` fences, through the same two stages an export runs. The code
 * is checked by reading it back: the SVG in the output is rasterized and handed
 * to an independent decoder. No WeasyPrint, Chromium or network.
 */

setQuiet(true);

let dir: string;

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-qr-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

async function render(body: string): Promise<{ html: string; warnings: string[] }> {
    const warnings: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]): void => { warnings.push(args.join(' ')); };
    resetWarnings();
    try {
        const file = path.join(dir, 'doc.md');
        const full = await convertMarkdownToHtml(file, body);
        const processed = await renderDiagramsAndImages(full, file);
        const html = processed.slice(processed.indexOf('<body'), processed.indexOf('</body>'));
        assert.equal(warnings.length, warningCount());
        return { html, warnings };
    } finally {
        console.error = original;
    }
}

const fence = (payload: string, info = 'qr'): string => `\`\`\`${info}\n${payload}\n\`\`\``;

const codes = (html: string): string[] => html.match(/<svg\b[\s\S]*?<\/svg>/g) ?? [];

/** The text a scanner would read from the SVG. */
async function decode(svg: string): Promise<string> {
    // Six pixels a module, whatever size the document asked for.
    const px = 6 * Number(/viewBox="0 0 (\d+)/.exec(svg)![1]);
    const sized = svg.replace(/ width="[^"]*" height="[^"]*" style="[^"]*"/, ` width="${px}" height="${px}"`);
    const { data, info } = await sharp(Buffer.from(sized))
        .flatten({ background: '#ffffff' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const found = jsQR(new Uint8ClampedArray(data), info.width, info.height);
    assert.ok(found, 'the code could not be read');
    return Buffer.from(found.binaryData).toString('utf8');
}

describe('```qr fences', () => {
    it('render as an inline SVG that reads back as the fence\'s text', async () => {
        const url = 'https://example.com/manuals/pump?rev=4&lang=nl#seal';
        const { html, warnings } = await render(fence(url));
        assert.deepEqual(warnings, []);
        assert.equal(codes(html).length, 1);
        assert.match(html, /<div class="diagram-figure qr-figure">\s*<svg [^>]*width="30mm" height="30mm"/);
        assert.doesNotMatch(html, /<img|<pre|<a /, 'vector, not a picture, and nothing fetched or linked');
        assert.equal(await decode(codes(html)[0]!), url);
    });

    it('keeps the quiet zone a scanner needs, on white', async () => {
        const svg = codes((await render(fence('quiet'))).html)[0]!;
        const side = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)![1]);
        assert.match(svg, new RegExp(`<rect width="${side}" height="${side}" style="fill:white"/>`));
        const starts = [...svg.matchAll(/M(\d+) (\d+)h(\d+)/g)];
        assert.ok(starts.length);
        for (const [, x, y, w] of starts) {
            assert.ok(Number(x) >= 4 && Number(y) >= 4 && Number(x) + Number(w) <= side - 4 && Number(y) < side - 4);
        }
    });

    for (const [what, payload] of [
        ['text beyond ASCII', 'Pömpe № 7: ± 0,5 µm, 東京 🚀'],
        ['more than one line', 'BEGIN:VCARD\nFN:Test Person\nEND:VCARD'],
        ['markup', '"><script>alert(1)</script><svg onload=x> & \'quotes\' $& $1'],
        ['a placeholder', 'https://example.com/{{Title}}'],
    ]) {
        it(`encodes ${what} as written`, async () => {
            const { html } = await render(fence(payload!));
            assert.doesNotMatch(html, /<script|onload=x>/);
            assert.equal(codes(html).length, 1, html);
            assert.equal(await decode(codes(html)[0]!), payload);
        });
    }

    it('keeps the label one attribute, whatever the payload holds', async () => {
        const { html } = await render(fence('a"b<c>d 🚀 e\u0001'));
        const open = /<svg [^>]*>/.exec(html)![0];
        assert.match(open, /aria-label="QR code: a&quot;b&lt;c&gt;d 🚀 e"/);
        assert.doesNotMatch(html, /class="emoji"/);
    });

    it('takes a size', async () => {
        const { html, warnings } = await render(fence('sized', 'qr size=45mm'));
        assert.deepEqual(warnings, []);
        assert.match(html, /width="45mm" height="45mm" style="width:45mm;height:45mm;/);
    });

    for (const info of ['qr size=45', 'qr size=2mm', 'qr size=1000mm', 'qr big', 'qr size=4em']) {
        it(`warns about "${info}" and keeps the default size`, async () => {
            const { html, warnings } = await render(fence('sized', info));
            assert.equal(warnings.length, 1, warnings.join('\n'));
            assert.match(warnings[0]!, /WARNING: .*qr/i);
            assert.match(html, /width="30mm" height="30mm"/);
        });
    }

    it('holds as much as a QR code can, and warns past that and renders nothing', async () => {
        const full = await render(fence('x'.repeat(2331)));
        assert.deepEqual(full.warnings, []);
        assert.equal(await decode(codes(full.html)[0]!), 'x'.repeat(2331));

        const over = await render(`before\n\n${fence('x'.repeat(2332))}\n\nafter`);
        assert.equal(over.warnings.length, 1);
        assert.match(over.warnings[0]!, /WARNING: .*2332 bytes.*2331/);
        assert.doesNotMatch(over.html, /<svg|qr-figure|xxxx/);
        assert.match(over.html, /before[\s\S]*after/);
    });

    it('counts bytes, not characters', async () => {
        const { warnings } = await render(fence('é'.repeat(1200)));
        assert.match(warnings[0]!, /2400 bytes/);
    });

    it('warns about an empty fence and renders nothing', async () => {
        const { html, warnings } = await render(fence('   '));
        assert.equal(warnings.length, 1);
        assert.doesNotMatch(html, /<svg|qr-figure|<pre/);
    });

    it('takes a Figure: caption, numbered with the other figures', async () => {
        const { html } = await render(
            `${fence('one')}\n\nFigure: The manual\n\n${fence('two')}\n\nFigure: The video`);
        assert.match(html, /<\/svg>\s*<\/div>\s*<p class="caption caption-figure" id="figure-1"><span class="caption-label">Figure 1\.<\/span> The manual/);
        assert.match(html, /id="figure-2"><span class="caption-label">Figure 2\.<\/span> The video/);
        assert.equal(codes(html).length, 2);
    });

    it('works inside a step', async () => {
        const { html } = await render('::: steps\n1. Scan this.\n\n   ```qr\n   step\n   ```\n:::');
        assert.equal(await decode(codes(html)[0]!), 'step');
    });

    for (const [where, body] of [
        ['a fence in a fence', `\`\`\`\`markdown\n${fence('shown')}\n\`\`\`\``],
        ['a tilde fence', `~~~\n${fence('shown')}\n~~~`],
        ['a fence in a list item', `- item\n\n  \`\`\`\`\n  \`\`\`qr\n  shown\n  \`\`\`\n  \`\`\`\``],
        ['a fence on a list marker line', `- \`\`\`\`\n  \`\`\`qr\n  shown\n  \`\`\`\n  \`\`\`\``],
        ['an indented block', '    ```qr\n    shown\n    ```'],
    ]) {
        it(`is shown as code inside ${where}`, async () => {
            const { html } = await render(body!);
            assert.doesNotMatch(html, /<svg|qr-figure/);
            assert.match(html, /```qr/);
        });
    }

    it('brings its styles only to a document that has one, in the HTML export too', async () => {
        const exported = async (name: string, body: string): Promise<string> => {
            const file = path.join(dir, `${name}.md`);
            fs.writeFileSync(file, `---\nTitle: T\nMode: html\n---\n\n${body}\n`);
            await main({ argv: ['--quiet', '--no-bump', file] });
            return fs.readFileSync(path.join(dir, `${name}.html`), 'utf8');
        };
        const withCode = await exported('code', fence('https://example.com'));
        assert.match(withCode, /\.qr-figure \{[^}]*break-inside: avoid/);
        assert.equal(await decode(codes(withCode).find(s => s.includes('QR code:'))!), 'https://example.com');
        assert.doesNotMatch(await exported('none', '```text\nqr\n```'), /qr-figure/);
    });
});

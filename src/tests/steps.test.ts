import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { main, renderDiagramsAndImages } from '../index';
import { convertMarkdownToHtml } from '../markdown';
import { setQuiet, resetWarnings, warningCount } from '../logger';

/**
 * `::: steps` and image `callouts`, through the same two stages an export runs:
 * the Markdown render and the shared preprocessing (captions, image inlining).
 * No WeasyPrint, Chromium or network; where the PDF's layout is the point, the
 * stylesheet's rules are asserted and the page itself is looked at by hand.
 */

setQuiet(true);

let dir: string;

before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-steps-'));
    const png = (w: number, h: number): Promise<Buffer> =>
        sharp({ create: { width: w, height: h, channels: 3, background: { r: 40, g: 90, b: 140 } } }).png().toBuffer();
    fs.writeFileSync(path.join(dir, 'photo.png'), await png(400, 300));
    fs.writeFileSync(path.join(dir, 'tall.png'), await png(200, 2000));
});

after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** Renders a document body and returns its HTML and the warnings it raised. */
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

/** The HTML of each step, from its `<li` to the next step's. */
function steps(html: string): string[] {
    return html.split(/(?=<li class="(?:[\w-]+ )*md-step[ "])/).slice(1);
}

/** The text column and the image column of one step. */
function columns(step: string): { text: string; media: string } {
    const at = step.indexOf('<div class="md-step-media">');
    return at === -1 ? { text: step, media: '' } : { text: step.slice(0, at), media: step.slice(at) };
}

const badges = (html: string): string[] =>
    [...html.matchAll(/<span class="md-step-badge">([^<]*)<\/span>/g)].map(m => m[1]);

describe('::: steps', () => {
    it('makes each item of the ordered list a numbered step with its image beside the text', async () => {
        const { html, warnings } = await render([
            '::: steps',
            '1. Open the valve.',
            '',
            '   ![Valve](photo.png)',
            '',
            '2. Check the gauge.',
            '3. Close the lid.',
            '   ![Lid](photo.png)',
            ':::',
        ].join('\n'));

        assert.deepEqual(warnings, []);
        assert.match(html, /<div class="md-steps">/);
        assert.deepEqual(badges(html), ['1', '2', '3']);

        const [one, two, three] = steps(html);
        assert.match(columns(one).text, /class="md-step-text">[\s\S]*Open the valve\./);
        assert.doesNotMatch(columns(one).text, /<img/);
        assert.match(columns(one).media, /<p><img src="data:image\/png[^>]*alt="Valve"[^>]*><\/p>/);

        assert.equal(columns(two).media, '', 'a step without an image has no image column');
        assert.match(two, /Check the gauge\./);

        assert.match(columns(three).text, /Close the lid\./);
        assert.match(columns(three).media, /alt="Lid"/);
    });

    it('counts from the list\'s own start number', async () => {
        const { html } = await render('::: steps\n4. Four.\n5. Five.\n:::');
        assert.deepEqual(badges(html), ['4', '5']);
    });

    it('takes only the first image of the step itself; later and nested ones stay with the text', async () => {
        const { html } = await render([
            '::: steps',
            '1. Fit it.',
            '',
            '   - a part ![nested](photo.png)',
            '',
            '   ![first](photo.png)',
            '',
            '   ![second](photo.png)',
            '',
            '   1. sub-step',
            ':::',
        ].join('\n'));

        assert.equal(steps(html).length, 1, 'a nested ordered list is not a list of steps');
        const { text, media } = columns(steps(html)[0]);
        assert.match(media, /alt="first"/);
        assert.doesNotMatch(media, /alt="second"|alt="nested"/);
        assert.match(text, /alt="nested"[\s\S]*alt="second"/);
        assert.match(text, /sub-step/);
    });

    it('moves a linked image with its link, and a raw <img> tag', async () => {
        const { html } = await render([
            '::: steps',
            '1. Linked [![shot](photo.png)](https://example.com/live)',
            '2. Raw.',
            '',
            '   <img src="photo.png" alt="raw">',
            '3. Inline raw <img src="photo.png" alt="inline"> here.',
            ':::',
        ].join('\n'));

        const [linked, raw, inline] = steps(html).map(columns);
        assert.match(linked.media, /<a href="https:\/\/example\.com\/live"><img[^>]*alt="shot"[^>]*><\/a>/);
        assert.doesNotMatch(linked.text, /<a /);
        assert.match(raw.media, /alt="raw"/);
        assert.doesNotMatch(raw.text, /<img/);
        assert.match(inline.media, /alt="inline"/);
    });

    it('keeps a Figure: caption with the step\'s image, numbered as usual', async () => {
        const { html } = await render([
            '::: steps',
            '1. Read the plate.',
            '',
            '   ![Plate](photo.png)',
            '',
            '   Figure: The type plate',
            ':::',
        ].join('\n'));

        const { text, media } = columns(steps(html)[0]);
        assert.match(media, /id="figure-1"><span class="caption-label">Figure 1\.<\/span> The type plate/);
        assert.doesNotMatch(text, /type plate/);
    });

    it('numbers a redline\'s steps as the new document does: a deleted step takes no number', async () => {
        const source = (items: string[]): string =>
            `---\nTitle: R\nMode: html\n---\n\n::: steps\n${items.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n:::\n`;
        fs.writeFileSync(path.join(dir, 'before.md'), source(['Isolate.', 'Old check.', 'Drain.']));
        fs.writeFileSync(path.join(dir, 'after.md'), source(['Isolate.', 'Drain.']));
        await main({ argv: ['--quiet', '--no-bump', '--diff', path.join(dir, 'before.md'), path.join(dir, 'after.md')] });

        const html = fs.readFileSync(path.join(dir, 'after_redline.html'), 'utf8');
        assert.deepEqual(badges(html), ['1', '&times;', '2']);
        assert.match(steps(html)[1]!, /^<li class="rev-removed md-step">[\s\S]*<del>Old check\.<\/del>/);
    });

    it('warns when the container holds no ordered list, and renders what is there', async () => {
        const { html, warnings } = await render('::: steps\n- only bullets\n:::');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /steps.*no ordered list/);
        assert.match(html, /only bullets/);
        assert.doesNotMatch(html, /md-step-badge/);
    });

    it('leaves an ordered list outside the container alone', async () => {
        const body = '1. one\n\n   ![a](photo.png)\n2. two';
        const { html } = await render(body);
        assert.doesNotMatch(html, /md-step|md-callout/);
    });

    for (const [where, body] of [
        ['a code fence', '```\n::: steps\n1. a\n:::\n```'],
        ['a fence in a fence', '````markdown\n```\n::: steps\n1. a\n:::\n```\n````'],
        ['a fence in a list item', '- item\n\n      ::: steps\n      1. a\n      :::'],
        ['a fence on a list marker line', '- ```\n  ::: steps\n  1. a\n  :::\n  ```'],
    ]) {
        it(`shows the marker as code inside ${where}`, async () => {
            const { html } = await render(body);
            assert.doesNotMatch(html, /class="md-steps"|md-step-badge/);
            assert.match(html, /::: steps/);
        });
    }
});

describe('image callouts', () => {
    const marker = (n: string, left: string, top: string): string =>
        `<span class="md-callout" style="left:${left}%;top:${top}%">${n}</span>`;

    it('draws one numbered marker per entry, at its percentages, on any image', async () => {
        const { html, warnings } = await render('![Panel](photo.png){callouts="1:20%,35%; 2:60%,70%; 3 : 0% , 100%;"}');
        assert.deepEqual(warnings, []);
        assert.match(html, /<span class="md-callouts md-callouts-sized" style="max-width:400px"><img [^>]*alt="Panel"[^>]*>/);
        assert.ok(html.includes(marker('1', '20', '35') + marker('2', '60', '70') + marker('3', '0', '100')), html);
        assert.doesNotMatch(html, /callouts="/, 'the attribute does not reach the output');
    });

    it('takes decimals, and works on a raw <img> tag', async () => {
        const { html } = await render('<img src=\'photo.png\' callouts=\'7:12.5%,0.5%\'>');
        assert.ok(html.includes(marker('7', '12.5', '0.5')), html);
    });

    it('works on a step\'s image', async () => {
        const { html } = await render('::: steps\n1. Press.\n\n   ![b](photo.png){callouts="1:50%,50%"}\n:::');
        const { media } = columns(steps(html)[0]);
        assert.ok(media.includes(marker('1', '50', '50')), media);
    });

    it('still numbers the caption of an image with callouts', async () => {
        const { html } = await render('![c](photo.png){callouts="1:1%,1%"}\n\nFigure: Marked');
        assert.match(html, /<span class="md-callouts[\s\S]*<span class="caption-label">Figure 1\.<\/span> Marked/);
    });

    it('holds the box to the image\'s drawn size: a width attribute, or a height the page can take', async () => {
        const narrow = await render('![a](photo.png){width=200 callouts="1:1%,1%"}');
        assert.match(narrow.html, /style="max-width:200px"/);
        const share = await render('![a](photo.png){width=50% callouts="1:1%,1%"}');
        assert.match(share.html, /style="max-width:50%"/);
        // 200×2000 on A4: the page takes 220mm (831px) of height, so 83px of width.
        const tall = await render('![a](tall.png){callouts="1:1%,1%"}');
        assert.match(tall.html, /style="max-width:83px"/);
    });

    for (const value of ['1:20,35', '20%,35%', '1:120%,35%', '1:20%,35%; 2', 'one:2%,3%', '', '1:20%,35%;;2:1%,1%']) {
        it(`warns and draws the plain image for callouts="${value}"`, async () => {
            const { html, warnings } = await render(`![Bad](photo.png){callouts="${value}"}`);
            assert.equal(warnings.length, 1, warnings.join('\n'));
            assert.match(warnings[0], /WARNING: .*callouts/i);
            assert.match(html, /<p><img [^>]*alt="Bad"[^>]*><\/p>/);
            assert.doesNotMatch(html, /md-callout|callouts=/);
        });
    }

    it('lets no markup through from the value', async () => {
        const { html, warnings } = await render(
            '<img src="photo.png" callouts=\'1:1%,1%"><script>alert(1)</script>\'>');
        assert.equal(warnings.length, 1);
        assert.doesNotMatch(html, /md-callout/);
        assert.doesNotMatch(html, /callouts=/);
        assert.doesNotMatch(html, /<script/, 'the value leaves with its quotes, not without them');
    });

    it('reads a raw tag past a ">" inside one of its values', async () => {
        const { html, warnings } = await render('<img src="photo.png" alt="a > b" callouts="1:1%,1%">');
        assert.deepEqual(warnings, []);
        assert.ok(html.includes(marker('1', '1', '1')), html);
        assert.match(html, /alt="a > b"/);
    });

    it('does not act on an image written inside another tag\'s value', async () => {
        const raw = '<span title="<img callouts=\'1:1%,1%\'>">x</span>';
        const { html, warnings } = await render(raw);
        assert.deepEqual(warnings, []);
        assert.ok(html.includes(raw), html);
    });

    it('moves a raw step image whose value holds a ">"', async () => {
        const { html } = await render('::: steps\n1. Raw.\n\n   <img src="photo.png" alt="in > out">\n:::');
        assert.match(columns(steps(html)[0]).media, /alt="in > out"/);
    });

    it('warns about an attribute block that did not attach, and shows none of it', async () => {
        const { html, warnings } = await render('![a](photo.png){callouts="1:20%,35%}');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /callouts/);
        assert.doesNotMatch(html, /\{callouts/);
        assert.doesNotMatch(html, /md-callout/);
    });

    it('is not read from alt text that mentions it', async () => {
        const { html, warnings } = await render('![set callouts=1:2%,3% here](photo.png)');
        assert.deepEqual(warnings, []);
        assert.doesNotMatch(html, /md-callout/);
        assert.match(html, /alt="set callouts=1:2%,3% here"/);
    });

    it('is shown, not acted on, inside code', async () => {
        const { html, warnings } = await render('```\n![a](photo.png){callouts="nonsense"}\n```\n\n`<img callouts=x>`');
        assert.deepEqual(warnings, []);
        assert.doesNotMatch(html, /md-callout/);
    });
});

describe('steps and callouts styles', () => {
    const document = (body: string): string =>
        `---\nTitle: T\nTheme: default\nStyle: Navy\nMode: html\n---\n\n${body}\n`;

    async function exported(name: string, body: string): Promise<string> {
        const file = path.join(dir, `${name}.md`);
        fs.writeFileSync(file, document(body));
        await main({ argv: ['--quiet', '--no-bump', file] });
        return fs.readFileSync(path.join(dir, `${name}.html`), 'utf8');
    }

    /** The `<style>` elements this feature adds. */
    const own = (html: string): string =>
        [...html.matchAll(/<style>[\s\S]*?<\/style>/g)].map(m => m[0])
            .filter(s => /\.md-step|\.md-callout/.test(s)).join('\n');

    it('uses the theme\'s variables, holds a step together and stacks the image on a narrow screen', async () => {
        const css = own(await exported('styled',
            '::: steps\n1. a\n\n   ![a](photo.png){callouts="1:1%,1%"}\n:::'));
        assert.match(css, /var\(--brand-main/);
        assert.match(css, /\.md-step \{[^}]*break-inside: avoid/);
        // A table and not a flex row: WeasyPrint puts a flex item beside the END
        // of a step that is longer than a page.
        assert.match(css, /\.md-step-row \{[^}]*display: table/);
        assert.doesNotMatch(css, /display: flex/);
        assert.match(css, /@media screen and \(max-width: \d+px\)/);
        assert.match(css, /\.md-callout \{[^}]*position: absolute/);
        assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'no hex colour is restated');
    });

    it('writes the numbers in whichever of black and white reads on the style\'s colour', async () => {
        const body = '::: steps\n1. a\n\n   ![a](photo.png){callouts="1:1%,1%"}\n:::';
        const textColours = async (style: string): Promise<string[]> => {
            const file = path.join(dir, `badge-${style}.md`);
            fs.writeFileSync(file, `---\nTitle: T\nStyle: ${style}\nMode: html\n---\n\n${body}\n`);
            await main({ argv: ['--quiet', '--no-bump', file] });
            const css = own(fs.readFileSync(path.join(dir, `badge-${style}.html`), 'utf8'));
            return [...css.matchAll(/\.md-(?:step-badge|callout) \{[^}]*?[;{\s]color: (\w+);/g)].map(m => m[1]!);
        };
        assert.deepEqual(await textColours('Navy'), ['white', 'white']);
        assert.deepEqual(await textColours('Green'), ['black', 'black']);
    });

    it('adds nothing to a document that uses neither', async () => {
        const html = await exported('plain', '1. a\n\n   ![a](photo.png)');
        assert.doesNotMatch(html, /md-step|md-callout/);
    });
});

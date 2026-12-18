import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { buildPreviewCover, previewCoverOverrides, sizePercentSvgs, wantsPreviewCover, PREVIEW_COVER_SCHEMA } from '../preview-cover';
import { setThemeRoots } from '../theme';

// Built with real themes: `modern` is full-bleed and its named styles carry a
// local photo, so nothing here reaches the network.

let dir: string;
const doc = (front: string, body = '# Body\n'): string => `---\n${front}\n---\n\n${body}`;
const build = (source: string, extra: Partial<Parameters<typeof buildPreviewCover>[0]> = {}) =>
    buildPreviewCover({ file: path.join(dir, 'doc.md'), source, forcedTheme: null, themePaths: [],
                        remoteImages: false, env: {}, ...extra });

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmex-preview-cover-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); setThemeRoots([]); });

describe('wantsPreviewCover', () => {
    it('wants a cover for a pdf document', () => {
        assert.equal(wantsPreviewCover('pdf', true), true);
        assert.equal(wantsPreviewCover('html, pdf', true), true);
        // The export's own reading: parseModes takes modes as written.
        assert.equal(wantsPreviewCover('PDF', true), false);
    });

    it('gives an html-only document nothing, not a banner', () => {
        assert.equal(wantsPreviewCover('html', true), false);
    });

    it('honours Cover Page: false and a missing Mode', () => {
        assert.equal(wantsPreviewCover('pdf', false), false);
        assert.equal(wantsPreviewCover(null, true), false);
    });
});

describe('buildPreviewCover', () => {
    it('returns the cover, its theme folder, style and local dependencies', async () => {
        const r = await build(doc('Title: Hello\nMode: pdf\nTheme: Modern\nStyle: Cherry'));
        assert.equal(r.schema, PREVIEW_COVER_SCHEMA);
        assert.equal(r.theme, 'modern');
        assert.equal(r.style, 'Cherry');
        assert.match(r.html ?? '', /class="cover-page/);
        assert.match(r.html ?? '', /Hello/);
        assert.ok(r.deps.length > 0 && r.deps.every(d => path.isAbsolute(d)));
        assert.ok(r.deps.some(d => d.endsWith('cover.css')), 'the theme cover.css is watched');
    });

    it('scopes the CSS to the preview and keeps no @page', async () => {
        const r = await build(doc('Title: Hello\nMode: pdf\nTheme: modern\nStyle: Cherry'));
        assert.ok(!/@page/.test(r.css), 'no @page rule reaches the preview');
        for (const m of r.css.matchAll(/(?:^|})\s*([^@{}][^{}]*)\{/g))
            assert.match(m[1].trim(), /^#pme-preview/, `unscoped selector: ${m[1].trim()}`);
    });

    it('paints a full-bleed photo on the element, through the variable, once', async () => {
        const r = await build(doc('Title: Hello\nMode: pdf\nTheme: modern\nStyle: Cherry'));
        assert.match(r.css, /\.cover-page\s*\{[^}]*background-image:[^;}]*var\(--cover-photo\)/);
        assert.equal(r.css.match(/data:image\/jpeg;base64/g)?.length, 1, 'the photo is sent once');
    });

    it('carries the document palette and a custom Style colour on the cover frame', async () => {
        const r = await build(doc('Title: Hello\nMode: pdf\nTheme: modern\nStyle:\n  Color: "#123456"'));
        assert.equal(r.style, null);
        assert.match(r.css, /#pme-preview > \.pme-cover\s*\{[^}]*--brand-main:\s*#123456/i);
    });

    it('returns the theme without a cover for an html-only document', async () => {
        const r = await build(doc('Title: Hello\nMode: html\nTheme: modern\nStyle: Cherry'));
        assert.equal(r.html, null);
        assert.equal(r.css, '');
        assert.equal(r.theme, 'modern');
    });

    it('returns no cover for Cover Page: false or a document without Style', async () => {
        assert.equal((await build(doc('Title: A\nMode: pdf\nTheme: modern\nStyle: Cherry\nCover Page: false'))).html, null);
        assert.equal((await build(doc('Title: A\nMode: pdf\nTheme: modern'))).html, null);
    });

    it('applies project defaults, as an export does', async () => {
        const project = fs.mkdtempSync(path.join(dir, 'project-'));
        fs.writeFileSync(path.join(project, 'platen-markdown-export.json'),
            JSON.stringify({ frontmatterDefaults: { Theme: 'gaia', Style: 'Sky' } }));
        const r = await build(doc('Title: A\nMode: pdf'), { file: path.join(project, 'doc.md') });
        assert.equal(r.theme, 'gaia');
        assert.equal(r.style, 'Sky');
        assert.ok(r.html);
        assert.ok(r.deps.includes(path.join(project, 'platen-markdown-export.json')), 'the defaults file is watched');
    });

    it('lets --theme beat the document', async () => {
        const r = await build(doc('Title: A\nMode: pdf\nTheme: modern\nStyle: Sky'), { forcedTheme: 'gaia' });
        assert.equal(r.theme, 'gaia');
    });

    it('gives a remote cover logo a placeholder and makes no request when remote images are off', async () => {
        const r = await build(doc('Title: A\nMode: pdf\nTheme: modern\nStyle: Cherry\nCover Logo:\n  - Path: https://example.invalid/logo.png'));
        assert.match(r.html ?? '', /cover-logo-wrapper"?[^>]*><img src="data:image\/svg\+xml;base64,/);
    });

    it('refuses an http: cover logo even with remote images on', async () => {
        const r = await build(doc('Title: A\nMode: pdf\nTheme: modern\nStyle: Cherry\nCover Logo:\n  - Path: http://example.invalid/logo.png'),
                              { remoteImages: true });
        assert.match(r.html ?? '', /cover-logo-wrapper"?[^>]*><img src="data:image\/svg\+xml;base64,/);
    });
});

describe('sizePercentSvgs', () => {
    const svgUrl = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    const decode = (url: string) => Buffer.from(url.split(',')[1], 'base64').toString('utf8');

    it('gives a percentage-sized SVG its viewBox size', () => {
        const out = sizePercentSvgs(`<img src="${svgUrl('<svg width="100%" height="100%" viewBox="0 0 1961 593"><g/></svg>')}">`);
        const svg = decode(/src="([^"]+)"/.exec(out)?.[1] ?? '');
        assert.match(svg, /<svg width="1961" height="593" viewBox="0 0 1961 593">/);
    });

    it('leaves an SVG with real sizes, or with no viewBox, alone', () => {
        const sized = svgUrl('<svg width="40" height="20"><g/></svg>');
        const boxless = svgUrl('<svg width="100%" height="100%"><g/></svg>');
        assert.equal(sizePercentSvgs(sized), sized);
        assert.equal(sizePercentSvgs(boxless), boxless);
    });
});

describe('previewCoverOverrides', () => {
    it('reads a theme cover.preview.css beside cover.css, and nothing otherwise', () => {
        const css = path.join(dir, 'css');
        fs.mkdirSync(css, { recursive: true });
        assert.deepEqual(previewCoverOverrides(path.join(css, 'cover.css')), { css: '', file: null });
        fs.writeFileSync(path.join(css, 'cover.preview.css'), '.x { color: red; }');
        assert.deepEqual(previewCoverOverrides(path.join(css, 'cover.css')),
            { css: '.x { color: red; }', file: path.join(css, 'cover.preview.css') });
    });
});

describe('--preview-cover on the command line', () => {
    it('prints only the JSON on stdout, built from stdin rather than the file on disk', () => {
        const file = path.join(dir, 'unsaved.md');
        fs.writeFileSync(file, doc('Title: On disk\nMode: html'));
        const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'index.js'), '--preview-cover', file], {
            input: doc('Title: In the editor\nMode: pdf\nTheme: modern\nStyle: Cherry'),
            encoding: 'utf8',
            env: { ...process.env, EXPORT_THEME: '' },
        });
        const cover = JSON.parse(out) as { schema: number; theme: string; html: string | null };
        assert.equal(cover.schema, PREVIEW_COVER_SCHEMA);
        assert.equal(cover.theme, 'modern');
        assert.match(cover.html ?? '', /In the editor/);
        assert.equal(fs.readFileSync(file, 'utf8'), doc('Title: On disk\nMode: html'), 'the file is untouched');
    });
});

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { scaffoldTheme } from '../theme-scaffold';
import { ExitError } from '../errors';
import { THEMES_DIR, DEFAULT_THEME, loadTheme, listThemeEntries, setThemeRoots, setActiveTheme } from '../theme';
import { main } from '../index';
import { setQuiet } from '../logger';

/**
 * `scaffoldTheme` copies the installed `default` theme to a new folder.
 *
 * Every test works in a fresh directory under `os.tmpdir()` and removes it
 * afterwards, so nothing here writes into the repository. The export test runs
 * `main()` in `--mode html`, which needs no WeasyPrint, no Chromium and no
 * network.
 */

setQuiet(true);

const FIXTURE_DIR = path.join(__dirname, '..', '..', 'test-fixtures', 'pipeline');

const made: string[] = [];

/** A fresh temp directory holding an empty `themes` folder to scaffold into. */
function sandbox(): { root: string; parent: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-scaffold-'));
    made.push(root);
    const parent = path.join(root, 'themes');
    fs.mkdirSync(parent);
    return { root, parent };
}

/** Every path under `dir`, relative and `/`-separated, files and folders alike. */
function listing(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string, rel: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            out.push(r);
            if (e.isDirectory()) walk(path.join(d, e.name), r);
        }
    };
    walk(dir, '');
    return out.sort();
}

/** Path -> bytes for every file under `dir`. */
function snapshot(dir: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const rel of listing(dir)) {
        const full = path.join(dir, ...rel.split('/'));
        map.set(rel, fs.statSync(full).isDirectory() ? '<dir>' : fs.readFileSync(full).toString('base64'));
    }
    return map;
}

function exitCodeOf(fn: () => unknown): number | undefined {
    try { fn(); } catch (err) {
        assert.ok(err instanceof ExitError, `expected an ExitError, got ${String(err)}`);
        return err.exitCode;
    }
    return undefined;
}

after(() => {
    setThemeRoots([]);
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
afterEach(() => setThemeRoots([]));

describe('scaffoldTheme — what it makes', () => {
    it('produces a theme that loadTheme accepts, named for its folder', () => {
        const { parent } = sandbox();
        const result = scaffoldTheme(path.join(parent, 'acme-brand'));

        assert.equal(result.name, 'acme-brand');
        const theme = loadTheme(result.dir);
        assert.equal(theme.name, 'acme-brand');
        assert.equal(theme.dir, result.dir);
        assert.ok(Object.keys(theme.styles).length > 0, 'the default styles came along');
    });

    it('names the new theme in the manifest and nowhere keeps the old name', () => {
        const { parent } = sandbox();
        const { dir } = scaffoldTheme(path.join(parent, 'acme-brand'));
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'theme.json'), 'utf8')) as Record<string, unknown>;
        assert.equal(manifest.name, 'acme-brand');

        // Everything but the name is the default theme's manifest, untouched.
        const original = JSON.parse(
            fs.readFileSync(path.join(THEMES_DIR, DEFAULT_THEME, 'theme.json'), 'utf8'),
        ) as Record<string, unknown>;
        assert.deepEqual({ ...manifest, name: original.name }, original);
    });

    it('is listed as an external theme under its new name when its parent is a theme root', () => {
        const { parent } = sandbox();
        const { dir } = scaffoldTheme(path.join(parent, 'acme-brand'));
        setThemeRoots([parent]);

        const entry = listThemeEntries().find(e => e.name === 'acme-brand');
        assert.ok(entry, 'acme-brand is discoverable');
        assert.equal(entry.source, 'external');
        assert.equal(entry.dir, dir);
        assert.equal(entry.displayName, 'acme-brand');
    });

    it('carries the default theme\'s files, retitles the sample and adds a README', () => {
        const { parent } = sandbox();
        const { dir, files } = scaffoldTheme(path.join(parent, 'acme-brand'));

        for (const rel of ['theme.json', 'README.md', 'sample acme-brand.md',
            'css/theme.css', 'css/page.css', 'css/cover.css',
            'html/cover-page.html', 'html/revision-table.html',
            'logos/logo.svg', 'logos/logo-white.svg']) {
            assert.ok(files.includes(rel), `${rel} is in files`);
        }
        assert.ok(!files.includes('sample default.md'), 'the sample is renamed, not duplicated');

        const sample = fs.readFileSync(path.join(dir, 'sample acme-brand.md'), 'utf8');
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(sample)?.[1] ?? '';
        assert.match(frontmatter, /^Theme: "acme-brand"$/m);
        assert.match(frontmatter, /^Title: acme-brand — Theme sample\b/m);
        assert.match(frontmatter, /^\s*- Path: logos\/logo-white\.svg$/m);
        assert.ok(!sample.includes('../acme-logo-black.svg'), 'the body no longer points out of the folder');
        // The live include must resolve inside the new folder, not in this repository.
        const live = /^\[!include\]\(([^)\s#]+)/gm;
        const outsideFences = sample.replace(/^```[\s\S]*?^```/gm, '');
        for (const [, target] of outsideFences.matchAll(live))
            assert.ok(!target.startsWith('..'), `include ${target} stays inside the theme folder`);
        assert.ok(sample.includes('[!include](theme.json#L1-L9)'));
        assert.ok(fs.existsSync(path.join(dir, 'theme.json')));
        assert.ok(fs.existsSync(path.join(dir, 'logos', 'logo.svg')));

        const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
        assert.match(readme, /^# acme-brand$/m);
        assert.match(readme, /docs\/THEMES\.md/);
        assert.match(readme, /logos/i);
        assert.match(readme, /palettes/i);
        assert.match(readme, /cover/i);
    });

    it('copies binary assets byte for byte', () => {
        const { parent } = sandbox();
        const { dir } = scaffoldTheme(path.join(parent, 'acme-brand'));
        for (const rel of ['logos/logo.svg', 'logos/logo-white.svg']) {
            assert.deepEqual(
                fs.readFileSync(path.join(dir, ...rel.split('/'))),
                fs.readFileSync(path.join(THEMES_DIR, DEFAULT_THEME, ...rel.split('/'))),
                rel,
            );
        }
    });

    it('accepts an existing empty directory as the target', () => {
        const { parent } = sandbox();
        const target = path.join(parent, 'prepared');
        fs.mkdirSync(target);
        const { files } = scaffoldTheme(target);
        assert.ok(files.includes('theme.json'));
        assert.equal(loadTheme(target).name, 'prepared');
    });

    it('exports a whole document with the scaffolded theme, strictly', async () => {
        const { root, parent } = sandbox();
        const { dir } = scaffoldTheme(path.join(parent, 'acme-brand'));

        // A copy of the fixture, so the export's source write-back and any
        // sibling output land in the temp directory and never in the repo.
        const work = path.join(root, 'doc');
        fs.mkdirSync(work);
        for (const f of ['document.md', 'included.md'])
            fs.copyFileSync(path.join(FIXTURE_DIR, f), path.join(work, f));
        const out = path.join(root, 'out.html');

        try {
            await main({ argv: ['--quiet', '--theme', dir, '--mode', 'html', '--no-bump', '--strict',
                '-o', out, path.join(work, 'document.md')] });
        } finally {
            setActiveTheme(DEFAULT_THEME);
        }

        assert.ok(fs.existsSync(out), 'the export wrote out.html');
        assert.match(fs.readFileSync(out, 'utf8'), /Pipeline Fixture/);
    });
});

describe('scaffoldTheme — what it refuses', () => {
    for (const bad of ['a b', '.hidden', '-x', 'x/..', 'x/.', '..', 'a:b']) {
        it(`refuses the name ${JSON.stringify(bad)} with code 2 and writes nothing`, () => {
            const { root, parent } = sandbox();
            assert.equal(exitCodeOf(() => scaffoldTheme(`${parent}${path.sep}${bad}`)), 2);
            assert.deepEqual(listing(root), ['themes'], 'nothing was written');
        });
    }

    it('judges the name as written, so a path ending in ".." is not scaffolded into its parent', () => {
        const { root, parent } = sandbox();
        assert.equal(exitCodeOf(() => scaffoldTheme(path.join(parent, 'sub') + path.sep + '..')), 2);
        assert.deepEqual(listing(root), ['themes']);
    });

    it('refuses a non-empty target with code 2 and leaves its contents byte-identical', () => {
        const { parent } = sandbox();
        const target = path.join(parent, 'taken');
        fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(target, 'mine.txt'), 'keep me');
        fs.writeFileSync(path.join(target, 'sub', 'blob.bin'), Buffer.from([0, 1, 2, 254, 255]));
        const before = snapshot(target);

        assert.equal(exitCodeOf(() => scaffoldTheme(target)), 2);
        assert.deepEqual(snapshot(target), before);
    });

    it('refuses a target that is an existing file with code 2', () => {
        const { parent } = sandbox();
        const target = path.join(parent, 'afile');
        fs.writeFileSync(target, 'x');
        assert.equal(exitCodeOf(() => scaffoldTheme(target)), 2);
        assert.equal(fs.readFileSync(target, 'utf8'), 'x');
    });

    it('refuses a symlink that points nowhere with code 2 and leaves the link in place', { skip: process.platform === 'win32' }, () => {
        // `stat` follows the link and calls the path absent; the scaffold then
        // failed to create the folder and removed the link while cleaning up.
        const { parent } = sandbox();
        const target = path.join(parent, 'dangling');
        fs.symlinkSync(path.join(parent, 'does-not-exist'), target);
        assert.equal(exitCodeOf(() => scaffoldTheme(target)), 2);
        assert.ok(fs.lstatSync(target).isSymbolicLink(), 'the link is still there');
        assert.equal(fs.readlinkSync(target), path.join(parent, 'does-not-exist'));
    });

    it('gives code 3 for a missing parent folder and creates nothing', () => {
        const { root } = sandbox();
        const code = exitCodeOf(() => scaffoldTheme(path.join(root, 'no', 'such', 'acme-brand')));
        assert.equal(code, 3);
        assert.deepEqual(listing(root), ['themes']);
    });
});

describe('scaffoldTheme — containment and exclusions', () => {
    it('lists only files that exist under dir, sorted, and writes nothing outside dir', () => {
        const { root, parent } = sandbox();
        const { dir, files } = scaffoldTheme(path.join(parent, 'acme-brand'));

        for (const rel of files)
            assert.ok(fs.statSync(path.join(dir, ...rel.split('/'))).isFile(), `${rel} exists`);
        assert.deepEqual(files, [...files].sort());
        assert.deepEqual(
            [...files].sort(),
            listing(dir).filter(rel => fs.statSync(path.join(dir, ...rel.split('/'))).isFile()).sort(),
            'files is every file in the folder, no more and no less',
        );

        const all = listing(root);
        assert.ok(all.every(p => p === 'themes' || p === 'themes/acme-brand' || p.startsWith('themes/acme-brand/')),
            `nothing outside the theme folder: ${all.join(', ')}`);
    });

    it('copies no rendered sample output and no .DS_Store', () => {
        const { parent } = sandbox();
        const { files } = scaffoldTheme(path.join(parent, 'acme-brand'));
        assert.deepEqual(files.filter(f => /(^|\/)\.DS_Store$/.test(f)), []);
        assert.deepEqual(files.filter(f => /sample.*_Rev.*\.(pdf|html)$/i.test(f)), []);
    });

    it('leaves the built-in default theme as it found it', () => {
        const before = snapshot(path.join(THEMES_DIR, DEFAULT_THEME));
        const { parent } = sandbox();
        scaffoldTheme(path.join(parent, 'acme-brand'));
        assert.deepEqual(snapshot(path.join(THEMES_DIR, DEFAULT_THEME)), before);
    });
});

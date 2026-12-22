import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { main } from '../index';
import { parseArgs } from '../cli';
import { ExitError } from '../errors';
import { FRONTMATTER_KEYS } from '../frontmatter-keys';
import { resetWarnings } from '../logger';
import { CONFIG_FILENAME } from '../projectconfig';
import { NOT_IN_A_PROFILE, resolveProfile } from '../profiles';

/** `--profile`: which profile a name finds, what it may set, and what an export makes of it. */

let dir: string;
const savedConfigHome = process.env.XDG_CONFIG_HOME;
before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-profiles-'));
    process.env.XDG_CONFIG_HOME = path.join(dir, 'config-home');   // no profile of whoever runs the tests
});
after(() => {
    if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedConfigHome;
    fs.rmSync(dir, { recursive: true, force: true });
});

const exits = (code: number, message?: RegExp) => (err: unknown): boolean =>
    err instanceof ExitError && err.exitCode === code && (!message || message.test(err.message));

/** A folder with a config file holding `profiles`, below `parent`. */
function folder(profiles: unknown, parent = dir): string {
    const f = fs.mkdtempSync(path.join(parent, 'p-'));
    if (profiles !== undefined) fs.writeFileSync(path.join(f, CONFIG_FILENAME), JSON.stringify({ profiles }));
    return f;
}

async function capture<T>(run: () => Promise<T> | T): Promise<{ result: T; warnings: string[] }> {
    const warnings: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => { warnings.push(String(line)); };
    resetWarnings();
    try { return { result: await run(), warnings }; } finally { console.error = original; }
}

/** Resolves against the project files only, with an empty home. */
const find = (name: string, from: string) => resolveProfile(name, from, 'linux', {}, path.join(dir, 'no-home'));

describe('parseArgs --profile', () => {
    it('takes its value in both spellings, is off by default and needs a value', () => {
        assert.equal(parseArgs(['doc.md']).profile, null);
        assert.equal(parseArgs(['--profile', 'customer', 'doc.md']).profile, 'customer');
        assert.equal(parseArgs(['--profile=customer', 'doc.md']).profile, 'customer');
        assert.throws(() => parseArgs(['doc.md', '--profile']), exits(2));
        assert.throws(() => parseArgs(['--preview-cover', '--profile', 'x', 'doc.md']), exits(2));
    });
});

describe('resolveProfile', () => {
    it('turns the profile into frontmatter the export reads', () => {
        const f = folder({ customer: { theme: 'modern', style: 'Cherry', mode: 'pdf,html', audience: 'customer',
            outputPattern: '{title}', frontmatter: { Watermark: 'COPY', 'TOC Depth': 2 } } });
        assert.deepEqual(find('customer', f), {
            name: 'customer', file: path.join(f, CONFIG_FILENAME),
            overrides: { Theme: 'modern', Style: 'Cherry', Mode: 'pdf,html', Audience: 'customer',
                'Output Pattern': '{title}', Watermark: 'COPY', 'TOC Depth': 2 },
        });
    });

    it('takes the nearest profile of a name, whole', () => {
        const top = folder({ a: { theme: 'modern', style: 'Cherry' }, b: { theme: 'gaia' } });
        const near = folder({ A: { theme: 'default' } }, top);
        assert.deepEqual(find('a', near).overrides, { Theme: 'default' });
        assert.equal(find('a', near).name, 'A');
        assert.deepEqual(find('b', near).overrides, { Theme: 'gaia' });
    });

    it('reads the user config last', () => {
        const home = fs.mkdtempSync(path.join(dir, 'home-'));
        const file = path.join(home, '.config', 'platen-markdown-export', 'config.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ profiles: { a: { theme: 'gaia' }, mine: { theme: 'gaia' } } }));
        const f = folder({ a: { theme: 'modern' } });
        assert.deepEqual(resolveProfile('a', f, 'linux', {}, home).overrides, { Theme: 'modern' });
        assert.deepEqual(resolveProfile('mine', f, 'linux', {}, home).overrides, { Theme: 'gaia' });
    });

    it('exits 2 for an unknown profile, naming the known ones or saying there are none', () => {
        const f = folder({ customer: {}, internal: {} });
        assert.throws(() => find('costumer', f), exits(2, /"costumer".*customer, internal/s));
        assert.throws(() => find('x', folder(undefined)), exits(2, /no profiles/i));
        for (const name of ['__proto__', 'constructor', 'toString'])
            assert.throws(() => find(name, f), exits(2), name);
    });

    it('exits 2 for a profile that cannot be used, naming the file and the key', () => {
        for (const [profile, key] of [
            ['x', 'object'], [[], 'object'], [{ theme: 3 }, 'theme'], [{ mode: 'docx' }, 'mode'], [{ mode: '' }, 'mode'],
            [{ audience: 'a, b' }, 'audience'], [{ outputPattern: '{nope}' }, 'nope'], [{ outputPattern: 5 }, 'outputPattern'],
            [{ frontmatter: 'x' }, 'frontmatter'], [{ style: 4 }, 'style'], [{ frontmatter: { Audience: 'a b' } }, 'audience'],
        ] as Array<[unknown, string]>) {
            const f = folder({ bad: profile });
            assert.throws(() => find('bad', f), exits(2, new RegExp(`${CONFIG_FILENAME}.*${key}`, 'is')), JSON.stringify(profile));
        }
    });

    it('does not judge a profile that was not asked for', async () => {
        const f = folder({ good: { theme: 'gaia' }, bad: { mode: 'docx', them: 1 } });
        const { result, warnings } = await capture(() => find('good', f));
        assert.deepEqual(result.overrides, { Theme: 'gaia' });
        assert.deepEqual(warnings, []);
    });

    it('warns about a key it does not know, in the profile and in its frontmatter', async () => {
        const f = folder({ a: { theme: 'gaia', them: 'x', frontmatter: { Clasification: 'Internal' } } });
        const { warnings } = await capture(() => find('a', f));
        assert.equal(warnings.length, 2, warnings.join('\n'));
        assert.match(warnings.join('\n'), /"them"/);
        assert.match(warnings.join('\n'), /Clasification/);
    });

    it('warns about "profiles" that is no object, and goes on to the next file', async () => {
        const top = folder({ a: { theme: 'gaia' } });
        const near = folder(['a'], top);
        const { result, warnings } = await capture(() => find('a', near));
        assert.deepEqual(result.overrides, { Theme: 'gaia' });
        assert.equal(warnings.length, 1);
    });

    it('leaves what the document says about its own history to the document', async () => {
        const f = folder({ a: { frontmatter: { Status: 'Released', revision: 9, Watermark: 'X',
            'Document Info': { Client: 'Acme', Status: 'Released', Revision: 9 } } } });
        const { result, warnings } = await capture(() => find('a', f));
        assert.deepEqual(result.overrides, { Watermark: 'X', 'Document Info': { Client: 'Acme' } });
        assert.equal(warnings.length, 4, warnings.join('\n'));
        const known = new Set(FRONTMATTER_KEYS.flatMap(k => [k.key, ...(k.aliases ?? [])]).map(k => k.toLowerCase()));
        for (const key of NOT_IN_A_PROFILE) assert.ok(known.has(key.toLowerCase()), key);
    });

    it('lets a named setting win over the same key in its frontmatter', () => {
        const f = folder({ a: { theme: 'gaia', frontmatter: { theme: 'modern', Lang: 'nl' } } });
        assert.deepEqual(find('a', f).overrides, { Theme: 'gaia', Lang: 'nl' });
    });
});

describe('main() with a profile', () => {
    const DOC = '---\nTitle: Doc title\nTheme: default\nStyle: Navy\nMode: pdf\nAudience: customer\nLang: en\nRevision: 1\nVariables: {Customer: Acme, City: Borne}\n---\n\n# T\n\n'
        + '::: only internal\nINTERNAL\n:::\n\n::: only customer\nCUSTOMER\n:::\n\n{{Customer}} in {{City}}.\n';
    const PROFILES = {
        customer: { audience: 'customer', mode: 'html' },
        internal: { audience: 'internal', mode: 'html', style: 'Grey',
            frontmatter: { 'Document Info': { Client: 'PROFILECLIENT' }, Lang: 'nl', Variables: { City: 'Holten' } } },
        branded:  { theme: 'modern', style: 'Cherry', mode: 'html', audience: 'internal' },
        named:    { audience: 'internal', mode: 'html', outputPattern: '{title}-{profile}' },
        plain:    { audience: 'internal', mode: 'html', outputPattern: '{title}' },
    };
    function project(doc = DOC, profiles: unknown = PROFILES): { file: string; files: () => string[]; read: (n: string) => string } {
        const f = folder(profiles);
        const file = path.join(f, 'doc.md');
        fs.writeFileSync(file, doc);
        return { file, files: () => fs.readdirSync(f).filter(n => !['doc.md', CONFIG_FILENAME].includes(n)).sort(),
                 read: n => fs.readFileSync(path.join(f, n), 'utf8') };
    }

    it('applies style, mode, audience and frontmatter over the document\'s own', async () => {
        const p = project();
        await main({ argv: ['--quiet', '--no-bump', '--strict', '--profile', 'internal', p.file] });
        assert.deepEqual(p.files(), ['doc_Rev1_internal.html']);
        const html = p.read('doc_Rev1_internal.html');
        assert.ok(html.includes('INTERNAL') && !html.includes('CUSTOMER'));
        assert.match(html, /PROFILECLIENT/);
        assert.match(html, /<html[^>]*lang="nl"/);
        assert.match(html, /Acme in Holten/, 'variables are merged per name');
    });

    it('takes theme and style from the profile', async () => {
        const p = project();
        const out = await inspect(p.file, '--profile', 'branded');
        assert.equal(out.theme, 'modern');
        assert.equal(out.style, 'Cherry');
        assert.equal(out.audience, 'internal');
        assert.equal(out.mode, 'html');
        assert.equal(out.title, 'Doc title');
    });

    it('does not mark the name when the profile chooses the document\'s own audience', async () => {
        const p = project();
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'customer', p.file] });
        assert.deepEqual(p.files(), ['doc_Rev1.html']);
    });

    it('lets every explicit flag win', async () => {
        const p = project(DOC, { all: { theme: 'nonexistent', style: 'Navy', mode: 'pdf', audience: 'internal', outputPattern: '{title}' } });
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'all', '--theme', 'default', '--mode', 'html',
            '--audience', 'customer', '--output-pattern', '{name}-flag', p.file] });
        assert.deepEqual(p.files(), ['doc-flag.html']);
        assert.ok(p.read('doc-flag.html').includes('CUSTOMER') && !p.read('doc-flag.html').includes('INTERNAL'));
        const out = path.join(path.dirname(p.file), 'x.html');
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'all', '--theme', 'default', '--mode', 'html', '-o', out, p.file] });
        assert.ok(fs.existsSync(out));
    });

    it('takes the name a profile spells out as it is, and fills in {profile}', async () => {
        const p = project();
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'NAMED', p.file] });
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'plain', p.file] });
        assert.deepEqual(p.files(), ['Doc title-named.html', 'Doc title.html']);
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'plain', '--audience', 'all', p.file] });
        assert.ok(p.files().includes('Doc title_all.html'), 'an audience the profile did not choose is marked');
    });

    it('marks the audience in a pattern the document brings', async () => {
        const p = project(DOC.replace('Lang: en', 'Output Pattern: "{title}"'));
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'internal', p.file] });
        assert.deepEqual(p.files(), ['Doc title_internal.html']);
        const q = project(DOC.replace('Lang: en', 'Output Pattern: "{title}_{profile}"'));
        await main({ argv: ['--quiet', '--no-bump', '--profile', 'internal', q.file] });
        assert.deepEqual(q.files(), ['Doc title_internal.html']);
    });

    it('works on an HTML input', async () => {
        const f = folder({ web: { mode: 'html', outputPattern: '{name}-{profile}', theme: 'default' } });
        const file = path.join(f, 'page.html');
        fs.writeFileSync(file, '<html><head></head><body><p>x</p></body></html>');
        await main({ argv: ['--quiet', '--profile', 'web', file] });
        assert.ok(fs.existsSync(path.join(f, 'page-web.html')));
    });

    it('exits 2 for an unknown profile before it writes anything', async () => {
        const p = project();
        await assert.rejects(main({ argv: ['--quiet', '--profile', 'nope', p.file] }), exits(2, /branded, customer, internal, named, plain/));
        assert.deepEqual(p.files(), []);
        assert.equal(fs.readFileSync(p.file, 'utf8'), DOC);
    });

    it('never writes a value of the profile into the document, also on a release', async () => {
        const doc = '---\nTitle: T\nMode: html\nStatus: Released\nRevisions:\n    - Revision: 1\n      Date: "2020-01-01"\n      Author: A\n      Remarks: first\n---\n\n# T\n\nText.\n';
        const profiles = { x: { theme: 'default', style: 'Grey', audience: 'internal', outputPattern: '{title}-{profile}',
            frontmatter: { Title: 'PROFILETITLE', Lang: 'nl', Watermark: 'PROFILEMARK', Author: 'PROFILEAUTHOR', Status: 'PROFILESTATUS',
                'Document Info': { Client: 'PROFILECLIENT', Author: 'PROFILEAUTHOR' } } } };
        const withProfile = project(doc, profiles);
        const without = project(doc, undefined);
        await main({ argv: ['--quiet', '--release', '--release-note', 'note', '--profile', 'x', withProfile.file] });
        await main({ argv: ['--quiet', '--release', '--release-note', 'note', without.file] });
        const written = fs.readFileSync(withProfile.file, 'utf8');
        assert.equal(written, fs.readFileSync(without.file, 'utf8'));
        assert.notEqual(written, doc, 'the release was written');
        assert.ok(!/PROFILE|default|Grey|internal|Watermark/.test(written), written);
        assert.deepEqual(withProfile.files(), ['PROFILETITLE-x.html']);
    });
});

/** What `--inspect` prints for a document. */
async function inspect(file: string, ...argv: string[]): Promise<Record<string, unknown>> {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await main({ argv: ['--quiet', '--inspect', ...argv, file] }); } finally { console.log = original; }
    return JSON.parse(lines.join('\n')) as Record<string, unknown>;
}

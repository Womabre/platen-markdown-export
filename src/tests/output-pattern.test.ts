import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { main, describeDocument } from '../index';
import { parseArgs } from '../cli';
import { ExitError } from '../errors';
import { extractFrontmatter } from '../frontmatter';
import { outputPathFor } from '../plan';
import { resetWarnings } from '../logger';
import { outputNameFrom, parseOutputPattern, PATTERN_TOKENS, type PatternValues } from '../output-pattern';

/** Output patterns: the parser, the names it makes, and the files `main()` writes under them. */

let dir: string;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-pattern-')); });
after(()  => { fs.rmSync(dir, { recursive: true, force: true }); });

const exits = (code: number, message?: RegExp) => (err: unknown): boolean =>
    err instanceof ExitError && err.exitCode === code && (!message || message.test(err.message));

const values: PatternValues = {
    name: 'spec', title: 'Pump station', revision: '2', status: 'Work In Progress', date: '2026-01-15',
    audience: 'customer', profile: 'handover', lang: 'nl',
};
const name = (pattern: string, over: Partial<PatternValues> = {}, mark: string | null = null): string =>
    outputNameFrom(parseOutputPattern(pattern), { ...values, ...over }, mark);

describe('parseOutputPattern', () => {
    it('refuses a token it does not know, naming the ones it does', () => {
        assert.throws(() => parseOutputPattern('{name}_{author}'), exits(2, /\{author\}.*\{name\}.*\{title\}.*\{lang\}/s));
    });

    it('refuses a brace that belongs to no token, which would be left in the name', () => {
        for (const bad of ['{name', 'name}', '{}', '{{name}}', '{name}}', '{ti{tle}'])
            assert.throws(() => parseOutputPattern(bad), exits(2), bad);
    });

    it('refuses a folder in the pattern: the output stays beside the input', () => {
        for (const bad of ['out/{name}', '../{name}', '..\\{name}', '/tmp/{name}'])
            assert.throws(() => parseOutputPattern(bad), exits(2, /folder/), bad);
    });

    it('refuses an empty pattern', () => {
        for (const bad of ['', '   ', '.pdf']) assert.throws(() => parseOutputPattern(bad), exits(2), JSON.stringify(bad));
    });

    it('names where the pattern came from', () => {
        assert.throws(() => parseOutputPattern('{x}', 'Output Pattern'), exits(2, /Output Pattern/));
    });
});

describe('outputNameFrom', () => {
    it('fills in every token', () => {
        assert.equal(name(PATTERN_TOKENS.map(t => `{${t}}`).join('_')),
            'spec_Pump station_2_Work In Progress_2026-01-15_customer_handover_nl');
    });

    it('reads a token in any casing, with spaces inside the braces', () => {
        assert.equal(name('{Title} - { REVISION }'), 'Pump station - 2');
    });

    it('drops the extension a pattern spells out: the mode decides it', () => {
        for (const p of ['{name}.pdf', '{name}.HTML']) assert.equal(name(p), 'spec', p);
    });

    it('leaves out a token without a value, with the text attached to it', () => {
        const none = { revision: null, audience: '', status: undefined };
        assert.equal(name('{name}_Rev{revision}', none), 'spec');
        assert.equal(name('{name}_{audience}_{lang}', none), 'spec_nl');
        assert.equal(name('{audience}_{name}', none), 'spec');
        assert.equal(name('{title} - {status} - {date}', none), 'Pump station - 2026-01-15');
        assert.equal(name('{audience} {status} {name}', none), 'spec');
        assert.equal(name('{title} ({audience}) {lang}', none), 'Pump station nl');
    });

    it('refuses a name that comes out empty', () => {
        assert.throws(() => name('{audience}', { audience: null }), exits(2, /empty/));
        assert.throws(() => name('{title}', { title: '///' }), exits(2, /empty/));
    });

    it('writes a date as a date, however YAML handed it over', () => {
        assert.equal(name('{date}', { date: new Date('2026-01-15') }), '2026-01-15');
        assert.equal(name('{date}', { date: `${new Date('2026-01-15')}` }), '2026-01-15');
        assert.equal(name('{title}', { title: 2026 }), '2026');
    });

    it('lets no value out of the folder or into an invalid name', () => {
        for (const [title, want] of [
            ['../../x', 'x'], ['..\\..\\x', 'x'], ['/etc/passwd', 'etc-passwd'], ['C:\\x', 'C-x'],
            ['a/b', 'a-b'], ['a..b', 'a-b'], ['..', null], ['Pumps: "A" <B>|?*', 'Pumps- -A- -B'],
            ['a\0b\nc\td\u007fe\u0085f\u2028g', 'a-b-c-d-e-f-g'], ['trailing. ', 'trailing'], ['.hidden', 'hidden'],
            ['-rf', 'rf'], ['abc\u202Efdp.exe', 'abcfdp.exe'], ['zero\u200Bwidth', 'zerowidth'], ['a\uD800b', 'a-b'],
            ['Größe – 日本', 'Größe – 日本'], ['$& $1', '$& $1'], ['{name}', '{name}'],
        ] as const) {
            if (want === null) { assert.throws(() => name('{title}', { title }), exits(2)); continue; }
            assert.equal(name('{title}', { title }), want, JSON.stringify(title));
            const out = path.resolve('/docs', `${name('x{title}', { title })}.pdf`);
            assert.equal(path.dirname(out), path.resolve('/docs'));
        }
    });

    it('cleans the text of the pattern itself, and what two values make together', () => {
        assert.equal(name('{name}: {revision}?'), 'spec- 2');
        assert.equal(name('{name}.{revision}', { name: 'a.', revision: '.b' }), 'a.b');
        assert.equal(name('{name}..{revision}'), 'spec-2');
    });

    it('avoids the names Windows keeps for devices', () => {
        for (const device of ['CON', 'nul', 'Com1', 'LPT9', 'aux.txt'])
            assert.equal(name('{title}', { title: device }), `_${device}`);
        assert.equal(name('{title}', { title: 'console' }), 'console');
    });

    it('shortens a long value on a whole character and refuses a name no disk takes', () => {
        const long = name('{title}_{revision}', { title: 'é'.repeat(300) });
        assert.match(long, /^é+_2$/);
        assert.ok(Buffer.byteLength(long) <= 130);
        assert.equal(name('{title}', { title: '😀'.repeat(200) }).replace(/😀/g, ''), '');
        assert.throws(() => name('{title}{title}{title}', { title: 'x'.repeat(300) }), exits(2, /too long/));
        assert.throws(() => name(`${'x'.repeat(400)}{name}`), exits(2, /too long/));
    });

    it('adds the audience mark when it is given one', () => {
        assert.equal(name('{title}', {}, 'internal'), 'Pump station_internal');
    });
});

describe('outputPathFor with a pattern name', () => {
    const base = { inputFile: '/docs/report.md', htmlFile: '/docs/report.html', revision: '3', cliOutput: null };

    it('replaces the default name and suffixes; the mode gives the extension', () => {
        const opts = { ...base, audienceMark: 'x', patternName: 'My name' };
        assert.equal(outputPathFor('pdf', opts), path.join('/docs', 'My name.pdf'));
        assert.equal(outputPathFor('html', opts), path.join('/docs', 'My name.html'));
        assert.equal(outputPathFor('pdf', { ...opts, cliOutput: 'out.pdf' }), 'out.pdf');
    });

    it('never names the input, also not in another casing', () => {
        for (const patternName of ['report', 'Report'])
            assert.throws(() => outputPathFor('html', { ...base, inputFile: '/docs/report.html', patternName }), exits(2, /overwrite/));
        assert.throws(() => outputPathFor('html', { ...base, inputFile: '/docs/caf\u00e9.html', patternName: 'cafe\u0301' }), exits(2));
    });
});

describe('parseArgs --output-pattern', () => {
    it('takes its value in both spellings and is off by default', () => {
        assert.equal(parseArgs(['doc.md']).outputPattern, null);
        assert.ok(parseArgs(['--output-pattern', '{title}', 'doc.md']).outputPattern);
        assert.ok(parseArgs(['--output-pattern={title}', 'doc.md']).outputPattern);
    });

    it('refuses a missing value, an unknown token, and --output beside it', () => {
        assert.throws(() => parseArgs(['doc.md', '--output-pattern']), exits(2));
        assert.throws(() => parseArgs(['--output-pattern', '{foo}', 'doc.md']), exits(2, /--output-pattern.*\{foo\}/s));
        assert.throws(() => parseArgs(['--output-pattern', '{name}', '-o', 'x.pdf', 'doc.md']), exits(2, /--output /));
        assert.throws(() => parseArgs(['--preview-cover', '--output-pattern', '{name}', 'doc.md']), exits(2));
    });
});

describe('main() with an output pattern', () => {
    /** Writes `doc.md`, exports it, and lists what else the folder then holds. */
    async function exported(frontmatter: string, ...argv: string[]): Promise<{ files: string[]; warnings: string[] }> {
        const f = fs.mkdtempSync(path.join(dir, 'doc-'));
        fs.writeFileSync(path.join(f, 'doc.md'), `---\nMode: html\n${frontmatter}\n---\n\n# T\n\n::: except nobody\nText.\n:::\n`);
        const warnings: string[] = [];
        const original = console.error;
        console.error = (line: unknown) => { warnings.push(String(line)); };
        resetWarnings();
        try { await main({ argv: ['--quiet', '--no-bump', ...argv, path.join(f, 'doc.md')] }); }
        finally { console.error = original; }
        assert.deepEqual(fs.readdirSync(path.dirname(f)).filter(n => !n.startsWith('doc-')), [], 'nothing beside the folder');
        return { files: fs.readdirSync(f).filter(n => n !== 'doc.md'), warnings };
    }
    const files = async (...args: Parameters<typeof exported>): Promise<string[]> => (await exported(...args)).files;

    it('names the output from the document', async () => {
        assert.deepEqual(await files(
            'Title: Pump\nLang: nl\nAudience: customer\nStatus: Draft\nRevisions:\n  - {Revision: 1, Date: "2020-01-01"}\n  - {Revision: 2, Date: 2021-02-03}\nOutput Pattern: "{name} {title} {revision} {status} {date} {audience} {lang}"'),
        ['doc Pump 2 Draft 2021-02-03 customer nl.html']);
    });

    it('takes {date} from Document Info when there is no revision row, else today', async () => {
        assert.deepEqual(await files('Document Info: {Date: 2021-02-03}\nOutput Pattern: "{date}"'), ['2021-02-03.html']);
        const today = new Date().toISOString().slice(0, 10);
        assert.deepEqual(await files('Title: x\nOutput Pattern: "{date}"'), [`${today}.html`]);
    });

    it('lets the flag win over the key, and --output over both', async () => {
        assert.deepEqual(await files('Title: T\nOutput Pattern: "{title}-key"', '--output-pattern', '{title}-flag'), ['T-flag.html']);
        const out = path.join(fs.mkdtempSync(path.join(dir, 'doc-out-')), 'named.html');
        assert.deepEqual(await files('Title: T\nOutput Pattern: "{bogus}"', '--output', out), []);
        assert.ok(fs.existsSync(out));
    });

    it('keeps a title that climbs in the folder of the document', async () => {
        assert.deepEqual(await files('Title: "../../x"\nOutput Pattern: "{title}"'), ['x.html']);
    });

    it('exits 2 on an unknown token in the frontmatter, before rendering', async () => {
        await assert.rejects(exported('Output Pattern: "{nope}"'), exits(2, /Output Pattern.*\{nope\}/s));
        await assert.rejects(exported('Output Pattern: "{nope}"', '--dry-run'), exits(2));
    });

    it('warns about a pattern written without quotes', async () => {
        const { files: names, warnings } = await exported('Output Pattern: {title}');
        assert.deepEqual(names, ['doc.html']);
        assert.equal(warnings.filter(w => /Output Pattern.*quotes/.test(w)).length, 1, warnings.join('\n'));
    });

    it('keeps the redline mark', async () => {
        const old = path.join(dir, 'doc-old.md');
        fs.writeFileSync(old, '---\nTitle: T\n---\n\n# T\n\nOld.\n');
        assert.deepEqual(await files('Title: T\nOutput Pattern: "{title}"', '--diff', old), ['T_redline.html']);
    });

    it('marks an audience the pattern does not mention, and does not repeat one it does', async () => {
        assert.deepEqual(await files('Title: T\nOutput Pattern: "{title}"', '--audience', 'internal'), ['T_internal.html']);
        assert.deepEqual(await files('Title: T\nOutput Pattern: "{title} {audience}"', '--audience', 'internal'), ['T internal.html']);
        assert.deepEqual(await files('Title: T\nAudience: internal\nOutput Pattern: "{title}"', '--audience', 'internal'), ['T.html']);
    });

    it('is reported by --inspect', () => {
        const fm = extractFrontmatter('x.md', '---\noutput pattern: "{title}"\n---\n');
        assert.equal(describeDocument(fm, 'x.md').outputPattern, '{title}');
    });
});

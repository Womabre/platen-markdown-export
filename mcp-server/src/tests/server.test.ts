import { strict as assert } from 'assert';
import { after, before, describe, it } from 'node:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCliRunner, parseError, parseJson, parseWarnings, parseWouldWrite, resolveCli } from '../cli-runner';
import { createServer } from '../server';

// The real CLI, built in this checkout. These tests run it in html mode only,
// so they need neither WeasyPrint nor Chromium nor the network.
const CLI = resolveCli({}, path.join(__dirname, '..'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { writeFileAtomic } = require(path.join(path.dirname(CLI), 'fsutil.js')) as
    { writeFileAtomic: (f: string, d: string) => void };

const DOC = `---
Title: MCP Test
Document Info:
    Author: Tester
    Revision: 2
    Status: Work In Progress
Theme: default
Mode: html
---

# Hello

Some **text**.
`;

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

describe('platen MCP server', () => {
    let dir: string;
    let client: Client;

    async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
        return await client.callTool({ name, arguments: args }) as ToolResult;
    }
    const json = (r: ToolResult) => JSON.parse(r.content[0].text);

    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-mcp-test-'));
        fs.writeFileSync(path.join(dir, 'doc.md'), DOC);
        const server = createServer({ run: createCliRunner(CLI), writeFile: writeFileAtomic, baseDir: dir });
        const [a, b] = InMemoryTransport.createLinkedPair();
        client = new Client({ name: 'test', version: '0.0.0' });
        await Promise.all([server.connect(a), client.connect(b)]);
    });
    after(async () => {
        await client.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('lists every tool', async () => {
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map(t => t.name).sort(), [
            'check_setup', 'create_document', 'export_document', 'inspect_document', 'lint_document',
            'list_styles', 'list_templates', 'list_themes', 'redline_document', 'scaffold_theme',
            'validate_document',
        ]);
    });

    it('exports html, reports the exact file, and leaves the source untouched', async () => {
        const before = fs.readFileSync(path.join(dir, 'doc.md'), 'utf8');
        const r = await call('export_document', { path: 'doc.md' });
        assert.ok(!r.isError, r.content.map(c => c.text).join('\n'));
        const res = json(r);
        assert.equal(res.exported, true);
        assert.equal(res.outputs.length, 1);
        assert.equal(res.outputs[0].path, path.join(dir, 'doc_Rev2.html'));
        assert.equal(res.outputs[0].written, true);
        assert.ok(fs.statSync(res.outputs[0].path).size > 1000);
        assert.equal(fs.readFileSync(path.join(dir, 'doc.md'), 'utf8'), before);
    });

    it('exports for an audience under a pattern, and the file name says so', async () => {
        fs.writeFileSync(path.join(dir, 'offer.md'),
            DOC + '\n::: only internal\nMargin 42.\n:::\n\n::: only customer\nThank you.\n:::\n');
        const marked = json(await call('export_document', { path: 'offer.md', audience: 'customer' }));
        assert.equal(marked.outputs[0].path, path.join(dir, 'offer_Rev2_customer.html'));
        const html = fs.readFileSync(marked.outputs[0].path, 'utf8');
        assert.ok(html.includes('Thank you.') && !html.includes('Margin 42.'));

        const named = json(await call('export_document', { path: 'offer.md', audience: 'internal', outputPattern: '{name} for {audience}' }));
        assert.equal(named.outputs[0].path, path.join(dir, 'offer for internal.html'));
        assert.ok(fs.readFileSync(named.outputs[0].path, 'utf8').includes('Margin 42.'));

        const dry = json(await call('validate_document', { path: 'offer.md', audience: 'customer', outputPattern: '{title}' }));
        assert.equal(dry.wouldWrite[0].path, path.join(dir, 'MCP Test_customer.html'));
    });

    it('exports with a profile from the project config', async () => {
        fs.writeFileSync(path.join(dir, 'platen-markdown-export.json'),
            JSON.stringify({ profiles: { handout: { audience: 'customer', outputPattern: '{name} ({profile})' } } }));
        try {
            const r = json(await call('export_document', { path: 'offer.md', profile: 'handout' }));
            assert.equal(r.outputs[0].path, path.join(dir, 'offer (handout).html'));
            const unknown = await call('export_document', { path: 'offer.md', profile: 'nope' });
            assert.ok(unknown.isError);
            assert.match(unknown.content[0].text, /handout/);
        } finally {
            fs.rmSync(path.join(dir, 'platen-markdown-export.json'));
        }
    });

    it('does not replace a file a pattern or a profile names unless overwrite is set', async () => {
        const taken = path.join(dir, 'index.html');
        fs.writeFileSync(taken, 'someone else\'s page');
        const refused = await call('export_document', { path: 'offer.md', outputPattern: 'index' });
        assert.ok(refused.isError);
        assert.match(refused.content[0].text, /already exists\. Pass overwrite: true/);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'someone else\'s page');

        const dry = await call('validate_document', { path: 'offer.md', outputPattern: 'index' });
        assert.ok(dry.isError);
        assert.match(dry.content[0].text, /already exists/);

        fs.writeFileSync(path.join(dir, 'platen-markdown-export.json'),
            JSON.stringify({ profiles: { site: { outputPattern: 'index' } } }));
        try {
            const byProfile = await call('export_document', { path: 'offer.md', profile: 'site' });
            assert.ok(byProfile.isError);
            assert.equal(fs.readFileSync(taken, 'utf8'), 'someone else\'s page');
        } finally {
            fs.rmSync(path.join(dir, 'platen-markdown-export.json'));
        }

        const replaced = json(await call('export_document', { path: 'offer.md', outputPattern: 'index', overwrite: true }));
        assert.equal(replaced.outputs[0].path, taken);
        assert.ok(fs.readFileSync(taken, 'utf8').includes('<html'));
        fs.rmSync(taken);
    });

    it('refuses an audience or a pattern the CLI refuses, and output together with outputPattern', async () => {
        const bad = await call('export_document', { path: 'offer.md', audience: 'two words' });
        assert.ok(bad.isError);
        const slash = await call('export_document', { path: 'offer.md', outputPattern: '../{name}' });
        assert.ok(slash.isError);
        const dash = await call('export_document', { path: 'offer.md', audience: '--output=x.html' });
        assert.ok(dash.isError);
        assert.ok(!fs.existsSync(path.join(dir, 'x.html')));
        const both = await call('export_document', { path: 'offer.md', mode: ['html'], output: 'o.html', outputPattern: '{name}' });
        assert.ok(both.isError);
        assert.match(both.content[0].text, /one of them/);
    });

    it('refuses release without updateSource', async () => {
        const r = await call('export_document', { path: 'doc.md', release: true });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /updateSource/);
    });

    it('reports a missing document as a tool error', async () => {
        const r = await call('export_document', { path: 'nope.md' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /Document not found/);
    });

    it('surfaces a CLI failure with its exit meaning', async () => {
        const r = await call('validate_document', { path: 'doc.md', theme: 'no-such-theme' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /exit \d/);
    });

    it('validates without writing', async () => {
        const r = await call('validate_document', { path: 'doc.md', mode: ['html'] });
        assert.ok(!r.isError, r.content[0].text);
        assert.equal(json(r).wouldWrite[0].path, path.join(dir, 'doc_Rev2.html'));
    });

    it('inspects the frontmatter', async () => {
        const res = json(await call('inspect_document', { path: 'doc.md' }));
        assert.equal(res.title, 'MCP Test');
        assert.equal(res.revision, '2');
    });

    it('lists themes, styles and templates as JSON', async () => {
        const themes = json(await call('list_themes'));
        assert.ok(themes.some((t: { name: string }) => t.name === 'default'));
        const styles = json(await call('list_styles', { theme: 'default' }));
        assert.ok(Array.isArray(styles.styles) && styles.styles.length > 0);
        const templates = json(await call('list_templates'));
        assert.ok(templates.some((t: { name: string }) => t.name === 'report'));
    });

    it('creates a document from a template and refuses to overwrite it', async () => {
        const r = await call('create_document', { path: 'new.md', template: 'report', answers: { title: 'Fresh', author: 'Me' } });
        assert.ok(!r.isError, r.content[0].text);
        const body = fs.readFileSync(path.join(dir, 'new.md'), 'utf8');
        assert.match(body, /^---\nTitle: Fresh/);
        assert.match(body, /Author: Me/);

        const again = await call('create_document', { path: 'new.md' });
        assert.equal(again.isError, true);
        assert.match(again.content[0].text, /already exists/);

        const replaced = await call('create_document', { path: 'new.md', overwrite: true, answers: { title: 'Second' } });
        assert.ok(!replaced.isError, replaced.content[0].text);
        assert.match(fs.readFileSync(path.join(dir, 'new.md'), 'utf8'), /Title: Second/);
        // Nothing transient left in the document folder.
        assert.deepEqual(fs.readdirSync(dir).filter(f => /tmp/i.test(f)), []);
    });

    it('rejects unknown answer keys', async () => {
        const r = await call('create_document', { path: 'x.md', answers: { bogus: 1 } });
        assert.equal(r.isError, true);
        assert.ok(!fs.existsSync(path.join(dir, 'x.md')));
    });

    it('never lets an explicit output land on the document, even through a symlink', async () => {
        const before = fs.readFileSync(path.join(dir, 'doc.md'), 'utf8');
        fs.symlinkSync(path.join(dir, 'doc.md'), path.join(dir, 'link.html'));
        const r = await call('export_document', { path: 'doc.md', mode: ['html'], output: 'link.html', overwrite: true });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /document itself/);
        assert.equal(fs.readFileSync(path.join(dir, 'doc.md'), 'utf8'), before);
    });

    it('checks an explicit output: one mode, matching extension, no silent overwrite', async () => {
        const two = await call('export_document', { path: 'doc.md', mode: ['pdf', 'html'], output: 'x.pdf' });
        assert.match(two.content[0].text, /exactly one value/);
        const ext = await call('export_document', { path: 'doc.md', mode: ['html'], output: 'other.md' });
        assert.match(ext.content[0].text, /writes \.html/);

        fs.writeFileSync(path.join(dir, 'taken.html'), 'keep me');
        const taken = await call('export_document', { path: 'doc.md', mode: ['html'], output: 'taken.html' });
        assert.equal(taken.isError, true);
        assert.equal(fs.readFileSync(path.join(dir, 'taken.html'), 'utf8'), 'keep me');

        const replaced = await call('export_document', { path: 'doc.md', mode: ['html'], output: 'taken.html', overwrite: true });
        assert.ok(!replaced.isError, replaced.content[0].text);
        assert.ok(fs.statSync(path.join(dir, 'taken.html')).size > 1000);
    });

    it('never writes through a symlink onto another document', async () => {
        fs.writeFileSync(path.join(dir, 'notes.md'), '# my notes\n');
        fs.symlinkSync(path.join(dir, 'notes.md'), path.join(dir, 'other-link.html'));
        const r = await call('export_document', { path: 'doc.md', mode: ['html'], output: 'other-link.html', overwrite: true });
        assert.equal(r.isError, true, r.content[0].text);
        assert.equal(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8'), '# my notes\n');
    });

    it('never writes through a derived output name that is a symlink to a document', async () => {
        // doc.md at Revision 2 derives doc_Rev2.html; make that name point at a document.
        fs.rmSync(path.join(dir, 'doc_Rev2.html'), { force: true });
        fs.writeFileSync(path.join(dir, 'keep.md'), '# keep\n');
        fs.symlinkSync(path.join(dir, 'keep.md'), path.join(dir, 'doc_Rev2.html'));
        try {
            const r = await call('export_document', { path: 'doc.md' });
            assert.equal(r.isError, true, r.content[0].text);
            assert.equal(fs.readFileSync(path.join(dir, 'keep.md'), 'utf8'), '# keep\n');
        } finally {
            fs.rmSync(path.join(dir, 'doc_Rev2.html'), { force: true });
        }
    });

    it('validates an explicit output with the same rules the export applies', async () => {
        const r = await call('validate_document', { path: 'doc.md', mode: ['pdf', 'html'], output: 'x.pdf' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /exactly one value/);
    });

    it('reports a missing folder plainly', async () => {
        const r = await call('list_themes', { directory: 'no/such/folder' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /Folder does not exist/);
    });

    it('serves the frontmatter schema', async () => {
        const res = await client.readResource({ uri: 'platen://frontmatter-schema' });
        const schema = JSON.parse((res.contents[0] as { text: string }).text);
        assert.ok(schema.properties && 'Title' in schema.properties);
    });
});

// ── lint_document, redline_document, scaffold_theme ──────────────────────────

describe('platen MCP server: lint, redline and scaffold', () => {
    let dir: string;
    let client: Client;
    /** Every argument list the server handed the CLI. */
    const spawned: string[][] = [];

    type Structured = ToolResult & { structuredContent?: Record<string, unknown> };
    async function call(name: string, args: Record<string, unknown>): Promise<Structured> {
        return await client.callTool({ name, arguments: args }) as Structured;
    }
    /** A successful call: the typed result, which the text repeats. */
    async function result<T>(name: string, args: Record<string, unknown>): Promise<T> {
        const r = await call(name, args);
        assert.ok(!r.isError, r.content.map(c => c.text).join('\n'));
        assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
        return r.structuredContent as T;
    }
    const read = (name: string): string => fs.readFileSync(path.join(dir, name), 'utf8');

    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-mcp-parity-'));
        const head = '---\nTitle: Parity\nTheme: default\nMode: html\n---\n\n';
        fs.writeFileSync(path.join(dir, 'bad.md'), `${head}## One\n\n#### Four\n\n![](a.png)\n`);
        fs.writeFileSync(path.join(dir, 'old.md'), `${head}# Hello\n\nThe old sentence.\n`);
        fs.writeFileSync(path.join(dir, 'new.md'), `${head}# Hello\n\nThe new sentence.\n`);
        const runner = createCliRunner(CLI);
        const server = createServer({
            run: (args, opts) => { spawned.push(args); return runner(args, opts); },
            writeFile: writeFileAtomic,
            baseDir: dir,
        });
        const [a, b] = InMemoryTransport.createLinkedPair();
        client = new Client({ name: 'test', version: '0.0.0' });
        await Promise.all([server.connect(a), client.connect(b)]);
        // The client validates a typed result against the schema it was told about.
        await client.listTools();
    });
    after(async () => {
        await client.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('declares a result type for each of the three', async () => {
        const { tools } = await client.listTools();
        for (const name of ['lint_document', 'redline_document', 'scaffold_theme']) {
            const tool = tools.find(t => t.name === name);
            assert.ok(tool?.outputSchema?.properties, `${name} has no outputSchema`);
            assert.ok((tool.description ?? '').length > 100, `${name} needs a description an agent can act on`);
        }
    });

    it('lints a document and returns each finding with its rule and line', async () => {
        const before = read('bad.md');
        const res = await result<{ file: string; findings: { rule: string; line: number }[] }>(
            'lint_document', { path: 'bad.md' });
        assert.equal(res.file, path.join(dir, 'bad.md'));
        assert.deepEqual(res.findings.map(f => [f.rule, f.line]), [['heading-skip', 9], ['missing-alt', 11]]);
        assert.equal(read('bad.md'), before);
        assert.ok(spawned.at(-1)!.includes('--lint'));
    });

    it('leaves out the rules in skip, and passes the CLI\'s refusal of an unknown one on', async () => {
        const res = await result<{ findings: { rule: string }[] }>(
            'lint_document', { path: 'bad.md', skip: ['missing-alt'] });
        assert.deepEqual(res.findings.map(f => f.rule), ['heading-skip']);
        const bad = await call('lint_document', { path: 'bad.md', skip: ['no-such-rule'] });
        assert.equal(bad.isError, true);
        assert.match(bad.content[0].text, /Unknown lint rule "no-such-rule"/);
    });

    it('exports a redline against an older file, with the counts, and writes nothing to the sources', async () => {
        const before = [read('old.md'), read('new.md')];
        const res = await result<{
            exported: boolean; outputs: { path: string; written: boolean }[];
            comparedWith: string; changes: { added: number; removed: number; changed: number };
        }>('redline_document', { path: 'new.md', ref: 'old.md' });
        assert.equal(res.exported, true);
        assert.deepEqual(res.outputs.map(o => [o.path, o.written]), [[path.join(dir, 'new_redline.html'), true]]);
        assert.equal(res.comparedWith, 'old.md');
        assert.ok(res.changes.changed + res.changes.added + res.changes.removed >= 1, JSON.stringify(res.changes));
        assert.match(fs.readFileSync(res.outputs[0].path, 'utf8'), /redline-legend/);
        assert.deepEqual([read('old.md'), read('new.md')], before);
        assert.ok(spawned.at(-1)!.some(a => a === `--diff=${path.join(dir, 'old.md')}`), spawned.at(-1)!.join(' '));
    });

    it('takes a git ref, and reports one that does not exist', async () => {
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
        git('init', '-q');
        git('add', 'new.md');
        git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'one', '--no-gpg-sign');
        fs.appendFileSync(path.join(dir, 'new.md'), '\nAn added paragraph.\n');
        const res = await result<{ comparedWith: string; changes: { added: number } }>(
            'redline_document', { path: 'new.md', ref: 'HEAD', output: 'against-head.html', mode: ['html'] });
        assert.equal(res.comparedWith, 'HEAD');
        assert.equal(res.changes.added, 1);
        assert.ok(fs.existsSync(path.join(dir, 'against-head.html')));

        const unknown = await call('redline_document', { path: 'new.md', ref: 'no-such-ref' });
        assert.equal(unknown.isError, true);
        assert.match(unknown.content[0].text, /unknown git ref/);
    });

    it('gives an explicit redline output the checks an export gives it', async () => {
        fs.writeFileSync(path.join(dir, 'taken.html'), 'keep me');
        const r = await call('redline_document', { path: 'new.md', ref: 'old.md', mode: ['html'], output: 'taken.html' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /already exists/);
        assert.equal(read('taken.html'), 'keep me');

        fs.writeFileSync(path.join(dir, 'no-mode.md'), '# No mode\n');
        const nothing = await result<{ exported: boolean; reason: string }>(
            'redline_document', { path: 'no-mode.md', ref: 'old.md' });
        assert.equal(nothing.exported, false);
        assert.match(nothing.reason, /no Mode/);
    });

    it('scaffolds a theme folder and lists what it wrote', async () => {
        const res = await result<{ theme: string; directory: string; files: string[] }>(
            'scaffold_theme', { folder: 'acme' });
        assert.equal(res.theme, 'acme');
        assert.equal(res.directory, path.join(dir, 'acme'));
        for (const file of ['theme.json', 'README.md', 'sample acme.md', 'css/theme.css']) {
            assert.ok(res.files.includes(file), `${file} missing from ${res.files.join(', ')}`);
            assert.ok(fs.existsSync(path.join(res.directory, file)), file);
        }
        const again = await call('scaffold_theme', { folder: 'acme' });
        assert.equal(again.isError, true);
        assert.match(again.content[0].text, /is not empty/);
    });

    it('keeps the CLI\'s reading of the folder name as written', async () => {
        const r = await call('scaffold_theme', { folder: 'acme/..' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /Invalid theme name/);
    });

    it('refuses a path, ref or folder that starts with "-" before the CLI runs', async () => {
        const attempts: [string, Record<string, unknown>][] = [
            ['lint_document', { path: '--watch.md' }],
            ['lint_document', { path: 'bad.md', skip: ['--output=x'] }],
            ['redline_document', { path: '-new.md', ref: 'old.md' }],
            ['redline_document', { path: 'new.md', ref: '--output=x' }],
            ['redline_document', { path: 'new.md', ref: '-x' }],
            ['redline_document', { path: 'new.md', ref: 'old.md', output: '-o.html', mode: ['html'] }],
            ['redline_document', { path: 'new.md', ref: 'old.md', theme: '--release' }],
            ['redline_document', { path: 'new.md', ref: 'old.md', themePath: ['ok', '--open'] }],
            ['redline_document', { path: 'new.md', ref: 'old.md', pdfVariant: '--watch' }],
            ['scaffold_theme', { folder: '-t' }],
            ['scaffold_theme', { folder: '--setup' }],
        ];
        const runs = spawned.length;
        for (const [tool, args] of attempts) {
            const r = await call(tool, args);
            assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}`);
            assert.match(r.content[0].text, /starts with "-"/, `${tool} ${JSON.stringify(args)}`);
        }
        assert.equal(spawned.length, runs, 'no CLI run for any of them');
    });
});

describe('cli runner', () => {
    it('stops the CLI and everything it started when the call is cancelled', async () => {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-mcp-abort-'));
        try {
            fs.writeFileSync(path.join(work, 'doc.md'), DOC);
            const ac = new AbortController();
            // --watch runs until something stops it.
            const pending = createCliRunner(CLI)(['--watch', '--no-bump', '--mode', 'html', 'doc.md'],
                { cwd: work, timeoutMs: 60_000, signal: ac.signal });
            setTimeout(() => ac.abort(), 1500);
            const r = await pending;
            assert.equal(r.aborted, true);
            assert.equal(r.timedOut, false);
        } finally {
            fs.rmSync(work, { recursive: true, force: true });
        }
    });

    it('treats an already-cancelled call as cancelled without starting anything', async () => {
        const ac = new AbortController();
        ac.abort();
        const r = await createCliRunner(CLI)(['--version'], { cwd: os.tmpdir(), timeoutMs: 10_000, signal: ac.signal });
        assert.equal(r.aborted, true);
    });
});

describe('output parsers', () => {
    it('parses dry-run paths, with and without overwriting', () => {
        const out = '   0.1s  Would write : /a/b c_Rev1.html\n   0.1s  Would write : /a/b_Rev1.pdf (overwriting)\n';
        assert.deepEqual(parseWouldWrite(out), [
            { path: '/a/b c_Rev1.html', overwriting: false },
            { path: '/a/b_Rev1.pdf', overwriting: true },
        ]);
    });
    it('strips the logger prefix from warnings', () => {
        assert.deepEqual(parseWarnings('   2.1s  ⚠  WARNING: Image missing\nok\n'), ['Image missing']);
    });
    it('picks the Error: line and what follows', () => {
        assert.equal(parseError('noise\nError: template "x" not found\n  Available: a, b\n'),
            'Error: template "x" not found\n  Available: a, b');
    });
    it('finds JSON after a leading blank line', () => {
        assert.deepEqual(parseJson('\n  {"a": 1}\n'), { a: 1 });
    });
});

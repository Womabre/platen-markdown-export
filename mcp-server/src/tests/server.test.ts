import { strict as assert } from 'assert';
import { after, before, describe, it } from 'node:test';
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
            'check_setup', 'create_document', 'export_document', 'inspect_document',
            'list_styles', 'list_templates', 'list_themes', 'validate_document',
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

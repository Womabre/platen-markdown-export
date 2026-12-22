import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import * as http from 'http';
import { attachmentRefusal, attachSourceProblem, sourceAttachment } from '../pdf-attachments';
import { buildWeasyprintArgs, startServer, failedAttachments, WEASYPRINT_ALLOWED_PROTOCOLS } from '../weasyprint';
import { PDF_VARIANTS } from '../config';
import { extractFrontmatter } from '../frontmatter';
import { executeExport } from '../index';
import { openSourceDocument } from '../source-writeback';
import { resolveExportPlan } from '../plan';
import { setActiveTheme } from '../theme';
import { resetWarnings, warningCount, setQuiet } from '../logger';
import { ExitError } from '../errors';
import { fakeWeasyprint, EVERY_FLAG, type FakeWeasyprint } from './fake-weasyprint';

const posixOnly = { skip: process.platform === 'win32' };
const URL_ = 'http://127.0.0.1:5555/tok/doc.md';

let dir: string;
before(() => { setQuiet(true); setActiveTheme('default'); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-attach-')); });
after(()  => { setQuiet(false); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => resetWarnings());

const fmOf = (yaml: string) => extractFrontmatter(path.join(dir, 'x.md'), `---\nTitle: T\n${yaml}\n---\n`);

describe('Attach Source in the frontmatter', () => {
    it('is off by default and on for true, in any key casing', () => {
        assert.equal(fmOf('Lang: en').attachSource, false);
        assert.equal(fmOf('Attach Source: true').attachSource, true);
        assert.equal(fmOf('attach source: yes').attachSource, true);
        assert.equal(fmOf('Attach Source: false').attachSource, false);
        assert.equal(warningCount(), 0);
    });

    it('never takes a file name: anything but a yes or a no warns and attaches nothing', () => {
        assert.equal(fmOf('Attach Source: ../../.ssh/id_rsa').attachSource, false);
        assert.equal(warningCount(), 1);
        assert.equal(fmOf('Attach Source: [a.md, b.md]').attachSource, false);
        assert.equal(warningCount(), 2);
    });
});

describe('the bytes that are attached', () => {
    it('are the text that was rendered, under the source file\'s own name', () => {
        const file = path.join(dir, 'stamped.md');
        fs.writeFileSync(file, 'old date\n');
        const a = sourceAttachment(file, 'new date\n');
        assert.equal(a.name, 'stamped.md');
        assert.equal(a.content.toString('utf8'), 'new date\n');
    });

    it('are the file\'s own bytes when the text did not change, so a file that is not UTF-8 survives', () => {
        const file  = path.join(dir, 'latin1.md');
        const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]);   // "café" in Windows-1252, CRLF
        fs.writeFileSync(file, bytes);
        assert.deepEqual(sourceAttachment(file, fs.readFileSync(file, 'utf8')).content, bytes);
    });

    it('do not need the file to still be there', () => {
        assert.equal(sourceAttachment(path.join(dir, 'gone.md'), 'text').content.toString(), 'text');
    });
});

describe('which PDF variants take the source as an attachment', () => {
    it('allows it in an ordinary PDF, PDF/A-3, PDF/A-4e, PDF/A-4f and PDF/UA', () => {
        for (const v of [null, 'debug', 'pdf/a-3a', 'pdf/a-3b', 'pdf/a-3u', 'pdf/a-4e', 'pdf/a-4f', 'pdf/ua-1', 'pdf/ua-2'])
            assert.equal(attachmentRefusal(v), null, String(v));
    });

    it('refuses it in every other variant, by name', () => {
        const refused = PDF_VARIANTS.filter(v => attachmentRefusal(v) !== null);
        assert.deepEqual([...refused].sort(), ['pdf/a-1a', 'pdf/a-1b', 'pdf/a-2a', 'pdf/a-2b', 'pdf/a-2u', 'pdf/a-4u',
                                               'pdf/x-1a', 'pdf/x-3', 'pdf/x-4', 'pdf/x-5g']);
        for (const v of refused) assert.ok(attachmentRefusal(v)!.includes(v), v);
    });

    it('asks the binary only when the variant allows it', async () => {
        const never = async (): Promise<boolean> => { throw new Error('asked'); };
        assert.match((await attachSourceProblem('pdf/a-2b', never))!, /^WARNING: Attach Source: .*pdf\/a-2b/);
        assert.match((await attachSourceProblem(null, async () => false))!, /^WARNING: .*--attachment/);
        assert.equal(await attachSourceProblem('pdf/a-3b', async () => true), null);
    });
});

describe('the WeasyPrint arguments', () => {
    it('are exactly what they were without an attachment', () => {
        const plain = ['--optimize-images', '--dpi', '150', '--allowed-protocols', 'http,https,data', 'u', 'o.pdf'];
        assert.deepEqual(buildWeasyprintArgs('u', 'o.pdf', 150, null, true), plain);
        assert.deepEqual(buildWeasyprintArgs('u', 'o.pdf', 150, null, true, {}), plain);
        assert.deepEqual(buildWeasyprintArgs('u', 'o.pdf', 150, null, true, { attachment: null }), plain);
    });

    it('name one attachment and keep the protocol restriction', () => {
        const args = buildWeasyprintArgs('u', 'o.pdf', 150, 'pdf/a-3b', true, { attachment: { url: URL_, relationship: true } });
        assert.deepEqual(args, ['--optimize-images', '--dpi', '150',
            '--allowed-protocols', WEASYPRINT_ALLOWED_PROTOCOLS, '--pdf-variant', 'pdf/a-3b',
            '--attachment', URL_, '--attachment-relationship', 'Source', 'u', 'o.pdf']);
        assert.equal(WEASYPRINT_ALLOWED_PROTOCOLS, 'http,https,data');
    });

    it('leave the relationship out for a binary that has no such flag', () => {
        const args = buildWeasyprintArgs('u', 'o.pdf', 150, null, true, { attachment: { url: URL_, relationship: false } });
        assert.ok(args.includes('--attachment'));
        assert.ok(!args.includes('--attachment-relationship'));
    });
});

describe('the local server and the attachment', () => {
    const get = (port: number, target: string): Promise<{ status: number; type?: string; body: Buffer }> =>
        new Promise((resolve, reject) => {
            http.request({ hostname: '127.0.0.1', port, path: target }, res => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
            }).on('error', reject).end();
        });

    it('serves its bytes from memory, behind the token, whatever its name holds', async () => {
        const name  = 'Q1 & (Q2) #é? 100%.md';
        const bytes = Buffer.from([0x23, 0x20, 0xe9, 0x0a]);
        const { server, port, urlFor } = await startServer(path.join(dir, 'x.html'), { attachments: { [name]: bytes } });
        try {
            const { pathname } = new URL(urlFor(name));
            const ok = await get(port, pathname);
            assert.equal(ok.status, 200);
            assert.equal(ok.type, 'text/markdown');
            assert.deepEqual(ok.body, bytes);
            assert.equal((await get(port, `/${encodeURIComponent(name)}`)).status, 403);
        } finally { server.close(); }
    });
});

describe('an attachment WeasyPrint could not load', () => {
    it('is read from its stderr', () => {
        assert.deepEqual(failedAttachments('ERROR: Failed to load attachment: HTTPError: HTTP Error 404: Not Found\nWARNING: x\n'),
                         ['HTTPError: HTTP Error 404: Not Found']);
        assert.deepEqual(failedAttachments('WARNING: nothing here'), []);
    });
});

// ── A whole export, against a stand-in for the binary ─────────────────────────

describe('exporting with Attach Source', posixOnly, () => {
    const document = (extra: string): string =>
        `---\nTitle: Attach\nMode: pdf\nCover Page: false\n${extra}\nDocument Info:\n  Revision: 1\n  Status: Work In Progress\n`
        + 'Revisions:\n  - Revision: 1\n    Date: 2020-01-01\n    Author: A\n    Remarks: R\n---\n\n## One\n\nText é.\n';

    async function run(name: string, extra: string, wp: FakeWeasyprint, opts: { writes?: boolean; strict?: boolean } = {}): Promise<string> {
        const file = path.join(dir, `${name}.md`);
        fs.writeFileSync(file, document(extra));
        const source = openSourceDocument(file, { writes: opts.writes ?? false, release: false, note: null });
        const fm = extractFrontmatter(file, source.content);
        const htmlFile = path.join(dir, `${name}.html`);
        const plan = resolveExportPlan({
            inputFile: file, htmlFile, revision: fm.revision, cliTheme: null, fmTheme: fm.theme,
            cliStylesheet: null, themeStylesheetFile: null, cliMode: null, fmMode: fm.mode, cliOutput: null,
            cliDpi: null, cliPdfVariant: null, fmPdfVariant: fm.pdfVariant, cliInfographicIcons: null,
        });
        await executeExport({ inputFile: file, htmlFile, markdownFile: file, isMarkdownInput: true, fm, source,
            stylesheetPath: null, plan, weasyprintPath: wp.path, open: false, strict: opts.strict ?? false });
        return file;
    }

    it('attaches the source, byte for byte, and nothing else', async () => {
        const wp   = fakeWeasyprint(dir, 'wp-all');
        const file = await run('plain doc', 'Attach Source: true', wp, { strict: true });
        const args = wp.launches().at(-1)!;
        assert.equal(args.filter(a => a === '--attachment').length, 1);
        const url = new URL(args[args.indexOf('--attachment') + 1]);
        assert.equal(url.protocol, 'http:');
        assert.equal(url.hostname, '127.0.0.1');
        assert.match(url.pathname, /^\/[0-9a-f]{32}\/plain%20doc\.md$/);
        assert.equal(args[args.indexOf('--allowed-protocols') + 1], 'http,https,data');
        const [attached] = wp.attachments();
        assert.equal(attached.status, 200);
        assert.deepEqual(attached.body, fs.readFileSync(file));
    });

    it('attaches the date it stamps, so the attachment equals the file afterwards', async () => {
        const wp   = fakeWeasyprint(dir, 'wp-stamp');
        const file = await run('stamp', 'Attach Source: true', wp, { writes: true });
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /2020-01-01/, 'the export stamped the source');
        assert.deepEqual(wp.attachments()[0].body, fs.readFileSync(file));
    });

    it('launches WeasyPrint as before when the key is off', async () => {
        const wp = fakeWeasyprint(dir, 'wp-off');
        await run('off', '', wp, { strict: true });
        const args = wp.launches().at(-1)!;
        assert.deepEqual(args.slice(0, -2), ['--optimize-images', '--dpi', args[2], '--allowed-protocols', 'http,https,data']);
    });

    it('warns and attaches nothing when the variant forbids it', async () => {
        const wp = fakeWeasyprint(dir, 'wp-variant');
        await assert.rejects(run('variant', 'Attach Source: true\nPDF Variant: pdf/a-2b', wp, { strict: true }),
                             (err: unknown) => err instanceof ExitError && err.exitCode === 6);
        assert.ok(!wp.launches().at(-1)!.includes('--attachment'));
    });

    it('warns and attaches nothing when the binary has no --attachment', async () => {
        // It does have the longer flag, which must not be taken for the shorter one.
        const wp = fakeWeasyprint(dir, 'wp-old', EVERY_FLAG.filter(f => f !== '--attachment'));
        await run('old', 'Attach Source: true', wp);
        assert.equal(warningCount(), 1);
        assert.ok(!wp.launches().at(-1)!.includes('--attachment'));
    });

    it('warns when WeasyPrint could not load the attachment and exported anyway', async () => {
        const wp = fakeWeasyprint(dir, 'wp-fails', EVERY_FLAG, 'ERROR: Failed to load attachment: HTTPError: HTTP Error 500\n');
        await run('fails', 'Attach Source: true', wp);
        assert.equal(warningCount(), 1);
    });
});

import * as fs   from 'fs';
import * as path from 'path';

/**
 * A stand-in for the WeasyPrint binary, for tests that need to see how an
 * export launches it. Not a test file itself: `run-tests.js` only runs
 * `*.test.js`.
 *
 * It answers `--help` with the flags it is told it has, and otherwise does what
 * the real one does with its arguments and nothing more: fetches the document
 * and every `--attachment` URL, records what it got, and writes an output file.
 * A script with a shebang, so POSIX only; callers skip on Windows.
 */
export interface FakeWeasyprint {
    path: string;
    /** The argument vector of each render, oldest first. `--help` is not one. */
    launches(): string[][];
    /** The document of the last render, as it was served. */
    html(): string;
    /** What each `--attachment` URL of the last render answered. */
    attachments(): Array<{ status: number; type: string | null; body: Buffer }>;
}

export const EVERY_FLAG = ['--allowed-protocols', '--attachment', '--attachment-relationship', '--pdf-forms'];

export function fakeWeasyprint(dir: string, name: string, flags: string[] = EVERY_FLAG, stderr = ''): FakeWeasyprint {
    const file = path.join(dir, name);
    const log  = `${file}.log.json`;
    fs.writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(flags.map(f => `  ${f} VALUE`).join('\n'))}); process.exit(0); }
const get = async url => { const r = await fetch(url); return { status: r.status, type: r.headers.get('content-type'), body: Buffer.from(await r.arrayBuffer()).toString('base64') }; };
(async () => {
    const [url, out] = args.slice(-2);
    const attachments = [];
    for (let i = 0; i < args.length; i++) if (args[i] === '--attachment') attachments.push(await get(args[i + 1]));
    const past = fs.existsSync(${JSON.stringify(log)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(log)}, 'utf8')) : [];
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify([...past, { args, html: (await get(url)).body, attachments }]));
    process.stderr.write(${JSON.stringify(stderr)});
    fs.writeFileSync(out, '%PDF-1.7 fake');
})();
`, { mode: 0o755 });

    interface Entry { args: string[]; html: string; attachments: Array<{ status: number; type: string | null; body: string }> }
    const entries = (): Entry[] => fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, 'utf8')) as Entry[] : [];
    const last = (): Entry => {
        const entry = entries().at(-1);
        if (!entry) throw new Error('the fake WeasyPrint was never launched');
        return entry;
    };
    return {
        path: file,
        launches:    () => entries().map(e => e.args),
        html:        () => Buffer.from(last().html, 'base64').toString('utf8'),
        attachments: () => last().attachments.map(a => ({ ...a, body: Buffer.from(a.body, 'base64') })),
    };
}

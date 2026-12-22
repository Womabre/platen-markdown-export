import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { extractFrontmatter } from '../frontmatter';
import { buildHtmlExportPipeline, buildHtmlPipeline, renderDiagramsAndImages } from '../index';
import { convertMarkdownToHtml } from '../markdown';

/**
 * Drives a document through the real pipelines, for tests of a feature that
 * several stages take part in. No WeasyPrint, Chromium or network: the
 * documents hold no Mermaid, no icons and no remote images.
 */

/** A 1×1 PNG, for a document that needs a figure. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** A scratch folder holding `pic.png`; the caller removes it. */
export function makeDocDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platen-export-test-'));
    fs.writeFileSync(path.join(dir, 'pic.png'), Buffer.from(PIXEL, 'base64'));
    return dir;
}

export type Mode = 'pdf' | 'html';
export const MODES: readonly Mode[] = ['pdf', 'html'];

export interface Exported {
    /** The whole document. */
    html: string;
    /** The content element only: no styles, cover or banner. */
    body: string;
    /** The WARNING lines the export raised, colour codes stripped. */
    warnings: string[];
}

/** Runs `run` with the console silenced and returns the WARNING lines it raised. */
export async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
    const realLog = console.log, realError = console.error;
    const lines: string[] = [];
    console.log   = () => {};
    console.error = (line: string) => { lines.push(String(line)); };
    try {
        const result = await run();
        return { result, warnings: lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, '')).filter(l => l.includes('WARNING:')) };
    } finally {
        console.log = realLog; console.error = realError;
    }
}

/** The document's content element. */
export function contentOf(html: string): string {
    const m = /<div class="github-markdown-content">([\s\S]*)<\/div>\s*<\/div>\s*(?:<script>[\s\S]*<\/script>\s*)?<\/body>/.exec(html);
    if (!m) throw new Error('no content element in the exported HTML');
    return m[1];
}

/** Exports `body` to one or more modes over one shared render, as `executeExport` does. */
export async function exportModes(dir: string, body: string, frontmatter: string, modes: readonly Mode[]): Promise<Record<Mode, Exported>> {
    const file   = path.join(dir, 'doc.md');
    const source = `---\nTitle: Test\n${frontmatter}\n---\n\n${body}\n`;
    const fm     = extractFrontmatter(file, source);
    const { result, warnings } = await captureWarnings(async () => {
        const raw    = await convertMarkdownToHtml(file, source, fm);
        const shared = await renderDiagramsAndImages(raw, file, undefined, undefined, { lang: fm.lang });
        const out: Partial<Record<Mode, string>> = {};
        for (const mode of modes) {
            out[mode] = mode === 'pdf'
                ? await buildHtmlPipeline(shared, file, null, fm, Promise.resolve(null), Promise.resolve(''))
                : await buildHtmlExportPipeline(shared, file, null, fm);
        }
        return out;
    });
    return Object.fromEntries(modes.map(m => [m, { html: result[m]!, body: contentOf(result[m]!), warnings }])) as Record<Mode, Exported>;
}

/** Exports `body` in one mode (HTML unless told otherwise). */
export async function exportDoc(dir: string, body: string, frontmatter = '', mode: Mode = 'html'): Promise<Exported> {
    return (await exportModes(dir, body, frontmatter, [mode]))[mode];
}

/** The text a reader sees in a stretch of HTML; entities stay as they are. */
export function plain(html: string): string {
    return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

/** The text of every heading in the content that carries an id, in order. */
export function headingTexts(body: string): string[] {
    return [...body.matchAll(/<h([1-6])\b[^>]*\bid="[^"]*"[^>]*>([\s\S]*?)<\/h\1>/g)].map(m => plain(m[2]));
}

/** The entries of the rebuilt table of contents, in order. */
export function tocTexts(body: string): string[] {
    const nav = /<nav class="toc">([\s\S]*?)<\/nav>/.exec(body);
    return nav ? [...nav[1].matchAll(/<a [^>]*>([\s\S]*?)<\/a>/g)].map(m => plain(m[1])) : [];
}

import frontMatter from 'front-matter';
import * as path from 'path';
import { documentLabels } from './labels';
import { buildRedlineLegend, redlineBody, type RedlineStats } from './redline';
import { readOldRevision, type OldRevisionDeps } from './redline-source';
import type { AudienceFilter } from './audience';
import { audienceFilter } from './markdown';

// ── `--diff`: from two versions of a document to the text an export renders ───
//
// redline.ts compares two bodies and redline-source.ts finds the older one.
// This is the join between them and the export: it takes the document as it is
// now, the `--diff` value, and returns the document's own source with its body
// replaced by the marked-up one, which the ordinary pipeline then renders like
// any other document. Nothing here writes, and the frontmatter is passed
// through untouched, so the redline of a document is that document, same
// cover, same revision, with the changes drawn on it.

export interface Redline {
    /** The document's source, frontmatter as written, body carrying the marks. */
    source: string;
    stats: RedlineStats;
    /** What it was compared with, for the legend and the log. */
    comparedWith: string;
    /** The filter `source` went through, for the render to go on with and report. */
    audience: AudienceFilter;
}

/** The frontmatter block of a source, exactly as written, including its fences. */
function headOf(source: string, body: string): string {
    return source.endsWith(body) ? source.slice(0, source.length - body.length) : '';
}

/**
 * Builds the redline of `current` against the version `spec` names.
 *
 * Only the bodies are compared: a change to the frontmatter is not a change to
 * what the document says, and the old revision's frontmatter is discarded. The
 * comparison runs before includes are resolved, so it shows what changed in
 * this document, not in a file it includes.
 *
 * Both sides are filtered for `audience` before they are compared: deleted
 * content is shown as text, so an internal block that is gone from the document
 * would otherwise be readable in the redline a customer gets.
 *
 * @throws ExitError from `readOldRevision` when the spec cannot be read.
 */
export function buildRedline(
    current: string,
    spec: string,
    documentPath: string,
    lang: string,
    deps?: OldRevisionDeps,
    audience: string | null = null,
): Redline {
    const old = readOldRevision(spec, documentPath, deps);
    const now = frontMatter(current);
    const filter = audienceFilter(audience);
    const separator = '';                // a comment would be compared, and shown as deleted text
    const before = audienceFilter(audience, { silent: true }).apply(frontMatter(old.text).body, old.label, { separator });
    const { body, stats } = redlineBody(before, filter.apply(now.body, path.basename(documentPath), { separator }));

    const l = documentLabels(lang);
    const legend = buildRedlineLegend(stats, old.label, {
        heading: l.redlineHeading, added: l.redlineAdded, removed: l.redlineRemoved,
        changed: l.redlineChanged, comparedWith: l.redlineComparedWith,
    });
    // A blank line on both sides: the legend is one HTML block, and whatever the
    // body starts with (a heading, a table) must begin a block of its own.
    return { source: `${headOf(current, now.body)}\n${legend}\n${body}`, stats, comparedWith: old.label, audience: filter };
}

/**
 * Where a redline goes: beside the ordinary output, marked as what it is.
 * `report_Rev3.pdf` becomes `report_Rev3_redline.pdf`, so a redline can never
 * land on, or be mistaken for, the document it is a picture of.
 */
export function redlineOutputPath(file: string): string {
    const ext = path.extname(file);
    return `${file.slice(0, file.length - ext.length)}_redline${ext}`;
}

/** Whether a rendered document is a redline, and so needs `REDLINE_CSS`. */
export function hasRedline(html: string): boolean {
    return html.includes('<div class="redline-legend">');
}

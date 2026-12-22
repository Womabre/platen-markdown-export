import * as path from 'path';
import type { ApprovalEntry, IncludedDocument } from './types';
import { escHtml, isReleasedStatus, reader, resolveRevision, scalarText } from './frontmatter';
import { documentLabels } from './labels';

// ── Front blocks: the sign-off table and the document register ───────────────
//
// Two blocks a controlled document carries in front of its content, both built
// from data and never written by hand: who prepared, reviewed and approved it
// (`Approvals`), and which revision of each included document it binds
// (`Document Register`).
//
// The Markdown render cannot place them, because where they belong is relative
// to the table of contents, and the TOC only exists once the finishing pipeline
// has wrapped it. So the render emits each block between a pair of comment
// markers and `placeFrontBlocks` (html.ts) moves it. The markers are comments so
// a block that is never moved, in a caller that skips the finishing pipeline,
// still renders where it stands.

export const APPROVALS_OPEN  = '<!--platen:approvals-->';
export const APPROVALS_CLOSE = '<!--/platen:approvals-->';
export const REGISTER_OPEN   = '<!--platen:register-->';
export const REGISTER_CLOSE  = '<!--/platen:register-->';

/** `[!approvals]` on its own line: put the sign-off table here instead of before the TOC. */
export const APPROVALS_DIRECTIVE = /^[ \t]*\[!approvals\][ \t]*$/im;

/**
 * One table cell's text: escaped, and on one line.
 *
 * The line matters as much as the escaping. The sign-off table can replace an
 * `[!approvals]` directive in the Markdown body, where a blank line ends an
 * HTML block: a value written as a YAML block scalar with an empty line in it
 * would close the table early, and what follows would be read as Markdown.
 */
function cell(value: string): string {
    return escHtml(value.replace(/\s*[\r\n]+\s*/g, ' ').trim());
}

/**
 * The sign-off table. The last column is left empty on purpose: it is where a
 * signature goes on paper.
 *
 * One element with no blank line inside it, so that when it replaces an
 * `[!approvals]` directive in the Markdown body it is a single HTML block and
 * no line of it is read as Markdown. `data-generated` tells `--lint` this table
 * is the exporter's, not an uncaptioned one of the author's.
 */
export function buildApprovalsBlock(approvals: ApprovalEntry[], lang: string): string {
    if (!approvals.length) return '';
    const l = documentLabels(lang);
    const rows = approvals.map(a =>
        `<tr><td>${cell(a.role)}</td><td>${cell(a.name)}</td><td>${cell(a.date)}</td>`
        + '<td class="approval-signature"></td></tr>').join('\n');
    return '<div class="doc-block doc-approvals">\n'
         + `<p class="doc-block-heading">${escHtml(l.approvalsHeading)}</p>\n`
         + '<table data-generated class="doc-block-table">\n'
         + `<thead><tr><th>${escHtml(l.approvalRole)}</th><th>${escHtml(l.approvalName)}</th>`
         + `<th>${escHtml(l.approvalDate)}</th><th>${escHtml(l.approvalSignature)}</th></tr></thead>\n`
         + `<tbody>\n${rows}\n</tbody>\n</table>\n</div>`;
}

/**
 * What is wrong with the sign-off of a document that says it is released.
 *
 * A row with no name or no date is an open signature. That is the normal state
 * of a document in work, and the one thing a released document must not have,
 * so it is reported only then and `--strict` can refuse the export.
 */
export function approvalWarnings(approvals: ApprovalEntry[], status: string | null): string[] {
    if (!isReleasedStatus(status)) return [];
    return approvals.flatMap(a => {
        const missing = [!a.name.trim() && 'name', !a.date.trim() && 'date'].filter(Boolean);
        return missing.length
            ? [`WARNING: Approvals: "${a.role || '(no role)'}" has no ${missing.join(' and no ')}, but Status is ${status}`]
            : [];
    });
}

/**
 * How a document included whole describes itself, for the register.
 *
 * The title is its own `Title`, else its first heading, else its file name. The
 * date is the date of its newest revision when it keeps a history, because that
 * is the date the revision in the same row was made.
 */
export function describeIncludedDocument(file: string, attributes: unknown, body: string): IncludedDocument {
    const at   = reader(attributes);
    const info = reader(at('Document Info'));
    const rows = at('Revisions');
    const last = reader(Array.isArray(rows) ? rows.at(-1) : undefined);
    // Fenced blocks are dropped first: a `# comment` in a shell example is not
    // the document's heading.
    const prose   = body.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t]*$/gm, '');
    const heading = /^#{1,6}[ \t]+(.+?)[ \t]*$/m.exec(prose)?.[1]?.replace(/[ \t]*\{[^}]*\}$/, '');
    return {
        file,
        title:    scalarText(at('Title')) || heading || path.basename(file, path.extname(file)),
        revision: resolveRevision(attributes) ?? '',
        status:   scalarText(info('Status') ?? at('Status')),
        date:     scalarText(last('Date') ?? info('Date') ?? at('Date')),
    };
}

/**
 * The register of a binder: one row per whole-document include, in reading
 * order, with the revision of each as that document states it.
 */
export function buildRegisterBlock(documents: IncludedDocument[], lang: string): string {
    if (!documents.length) return '';
    const l = documentLabels(lang);
    const rows = documents.map(d =>
        `<tr><td>${cell(d.title)}</td><td>${cell(d.revision)}</td>`
        + `<td>${cell(d.status)}</td><td>${cell(d.date)}</td></tr>`).join('\n');
    return '<div class="doc-block doc-register">\n'
         + `<p class="doc-block-heading">${escHtml(l.registerHeading)}</p>\n`
         + '<table data-generated class="doc-block-table">\n'
         + `<thead><tr><th>${escHtml(l.registerDocument)}</th><th>${escHtml(l.registerRevision)}</th>`
         + `<th>${escHtml(l.registerStatus)}</th><th>${escHtml(l.registerDate)}</th></tr></thead>\n`
         + `<tbody>\n${rows}\n</tbody>\n</table>\n</div>`;
}

/** Whether a rendered document carries a front block, and so needs `FRONT_BLOCKS_CSS`. */
export function hasFrontBlocks(html: string): boolean {
    return html.includes('class="doc-block ');
}

/**
 * Only what the theme's own table styling does not already give: the heading,
 * room to sign, and keeping a block on one page.
 */
export const FRONT_BLOCKS_CSS = `
.doc-block { margin: 1.5em 0; break-inside: avoid; page-break-inside: avoid; }
.doc-block-heading { font-weight: 700; font-size: 1.15em; margin: 0 0 0.4em; }
.doc-block-table { width: 100%; }
.doc-block-table td.approval-signature { min-width: 9em; height: 2.6em; }
`;

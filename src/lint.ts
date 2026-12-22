import { attrOf, hasAttr } from './attributes';
import { ExitError } from './errors';
import { INCLUDE_ATTR, LINE_ATTR } from './source-lines';

/**
 * Structural lint over the rendered HTML: mistakes a reviewer would otherwise
 * find in the PDF.
 *
 * The input is the output of `convertMarkdownToHtml` with `applyCaptions`
 * already applied, so a caption exists as the `<p class="caption
 * caption-table">` that follows its table. A finding has a line when the tag it
 * is about carries one (see source-lines.ts); every message also quotes the
 * offending text, which needs no line to be found.
 *
 * `review-overdue` is the one rule about the frontmatter rather than the HTML:
 * review-date.ts raises it and `reportLint` adds it to the findings.
 *
 * Nothing here renders, fetches or writes. Code samples are masked before any
 * rule looks at the document, so an `<img src=x>` shown inside a fence is never
 * read as an image.
 */

export const LINT_RULES = ['heading-skip', 'missing-alt', 'uncaptioned-table', 'broken-anchor', 'empty-link', 'review-overdue'] as const;
export type LintRule = typeof LINT_RULES[number];

export interface LintFinding {
    rule: LintRule;
    message: string;
    /** 1-based line in the linted file, frontmatter counted. Absent when the render cannot tell. */
    line?: number;
    /** For a finding inside an included file: the path its `[!include]` names; `line` is that directive's. */
    include?: string;
}

/**
 * Parses a comma-separated `--lint-skip` value.
 *
 * Names are matched case-insensitively and may be surrounded by spaces; empty
 * segments (a trailing comma) are ignored. An unknown name is a usage error
 * (exit 2), and the message lists the valid ones so the typo can be fixed from
 * the error alone.
 */
export function parseLintSkip(raw: string): Set<LintRule> {
    const skip = new Set<LintRule>();
    for (const part of raw.split(',')) {
        const name = part.trim().toLowerCase();
        if (!name) continue;
        const rule = LINT_RULES.find(r => r === name);
        if (!rule) {
            throw new ExitError(
                `Unknown lint rule "${part.trim()}" in --lint-skip. Valid rules: ${LINT_RULES.join(', ')}.`,
                2,
            );
        }
        skip.add(rule);
    }
    return skip;
}

// ── Reading the document ─────────────────────────────────────────────────────

/** Code samples, comments and script/style bodies: blanked before any rule runs. */
const MASKED_REGION = /<(pre|code|script|style|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi;

/** One tag, with quoted attribute values allowed to contain `>`. */
const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;

interface Tag {
    name:    string;
    closing: boolean;
    /** The whole tag as written, which `attrOf` reads. */
    text:    string;
    start:   number;
    end:     number;
}

/** Same-length blanks, so offsets (and therefore document order) survive. */
function maskCode(html: string): string {
    return html.replace(MASKED_REGION, (m: string) => ' '.repeat(m.length));
}

function tokenize(masked: string): Tag[] {
    return [...masked.matchAll(TAG)].map(m => ({
        name:    m[2].toLowerCase(),
        closing: m[1] === '/',
        text:    m[0],
        start:   m.index,
        end:     m.index + m[0].length,
    }));
}

function classesOf(tag: string): string[] {
    return (attrOf(tag, 'class') ?? '').split(/\s+/).filter(Boolean);
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all: string, body: string) => {
        if (body[0] === '#') {
            const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
        }
        return NAMED_ENTITIES[body.toLowerCase()] ?? all;
    });
}

/** The visible text of a stretch of HTML, whitespace collapsed. */
function textOf(html: string): string {
    return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function decodeFragment(fragment: string): string {
    try {
        return decodeURIComponent(fragment);
    } catch {
        return fragment;
    }
}

/** A short, single-line quote of `text` for a message. */
function quote(text: string, max = 60): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return `"${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}"`;
}

/** Content that makes a link visible even when it holds no words. */
const NON_TEXT_CONTENT = /<(img|svg|picture|video|canvas|iframe|object|input)\b/i;

/** Where the exporter's own tables live: lint does not ask them for a caption. */
const GENERATED_REGIONS: ReadonlyArray<{ tag: string; className: string }> = [
    { tag: 'div', className: 'frontmatter-table' },
    { tag: 'nav', className: 'toc' },
    { tag: 'div', className: 'glossary-section' },
];

/** The line, and include, the tag was marked with when it was rendered. */
function originOf(tag: string): Pick<LintFinding, 'line' | 'include'> {
    const line = Number(attrOf(tag, LINE_ATTR));
    if (!line) return {};
    const include = attrOf(tag, INCLUDE_ATTR);
    return include === null ? { line } : { line, include: decodeEntities(include) };
}

// ── The rules ────────────────────────────────────────────────────────────────

/**
 * Lints rendered HTML. Findings come back in document order; a rule in `skip`
 * contributes none.
 *
 * `html` is the output of convertMarkdownToHtml with applyCaptions already
 * applied by the caller.
 */
export function lintRenderedHtml(html: string, skip: ReadonlySet<LintRule> = new Set()): LintFinding[] {
    const masked = maskCode(html);
    const tags   = tokenize(masked);
    const found: Array<{ at: number; finding: LintFinding }> = [];
    const byStart = new Map(tags.map(t => [t.start, t.text]));
    const report = (at: number, rule: LintRule, message: string): void => {
        if (!skip.has(rule)) found.push({ at, finding: { rule, message, ...originOf(byStart.get(at) ?? '') } });
    };

    // A document that captions no table has chosen not to caption, and a
    // meeting note with one attendee table is not a mistake. The finding worth
    // raising is the table that was forgotten in a document that captions the
    // others, so that is the only case the rule reports.
    const captionsTables = tags.some(t =>
        !t.closing && t.name === 'p' && classesOf(t.text).includes('caption-table'));

    // Targets first: a link may point forward, to a footnote or a later heading.
    // `<a name>` is the older spelling of an id and still resolves a fragment.
    const targets = new Set<string>();
    for (const tag of tags) {
        if (tag.closing) continue;
        const id = attrOf(tag.text, 'id');
        if (id) targets.add(decodeEntities(id));
        const name = tag.name === 'a' ? attrOf(tag.text, 'name') : null;
        if (name) targets.add(decodeEntities(name));
    }

    let previousLevel = 0;
    let previousHeading = '';
    let tableDepth = 0;
    let tableStart = -1;       // index into `tags` of the outermost open <table>
    let tableCaption = false;  // saw a <caption> inside it
    let generatedRegion: { tag: string; depth: number } | null = null;

    for (let i = 0; i < tags.length; i++) {
        const tag = tags[i];

        // The exporter's own regions, tracked by matching same-name tags.
        if (generatedRegion) {
            if (tag.name === generatedRegion.tag) {
                generatedRegion.depth += tag.closing ? -1 : 1;
                if (generatedRegion.depth === 0) generatedRegion = null;
            }
        } else if (!tag.closing && GENERATED_REGIONS.some(r => r.tag === tag.name && classesOf(tag.text).includes(r.className))) {
            generatedRegion = { tag: tag.name, depth: 1 };
        }

        if (tag.closing) {
            if (tag.name === 'table' && tableDepth > 0 && --tableDepth === 0) checkTable(i);
            continue;
        }

        const heading = /^h([1-6])$/.exec(tag.name);
        if (heading) {
            const level = Number(heading[1]);
            const text  = headingText(i);
            if (previousLevel > 0 && level > previousLevel + 1) {
                report(tag.start, 'heading-skip',
                    `Heading level skip: <h${level}> ${quote(text)} follows <h${previousLevel}> ${quote(previousHeading)}`);
            }
            previousLevel   = level;
            previousHeading = text;
            continue;
        }

        if (tag.name === 'img') {
            const alt = attrOf(tag.text, 'alt');
            if (alt === null || !decodeEntities(alt).trim()) {
                const src = attrOf(tag.text, 'src');
                report(tag.start, 'missing-alt',
                    `Image without alt text: ${src ? quote(decodeEntities(src), 80) : '(no src)'}`);
            }
            continue;
        }

        if (tag.name === 'table') {
            if (tableDepth++ === 0) {
                tableStart   = i;
                tableCaption = false;
            }
            continue;
        }
        if (tag.name === 'caption' && tableDepth > 0) {
            tableCaption = true;
            continue;
        }

        if (tag.name === 'a') checkLink(tag, i);
    }

    return found.sort((a, b) => a.at - b.at).map(f => f.finding);

    /** The text between a heading's open tag and its matching close, from the original HTML. */
    function headingText(openIndex: number): string {
        const open  = tags[openIndex];
        const close = tags.slice(openIndex + 1).find(t => t.closing && t.name === open.name);
        return textOf(html.slice(open.end, close ? close.start : open.end));
    }

    function checkTable(closeIndex: number): void {
        const open  = tags[tableStart];
        const close = tags[closeIndex];
        if (!captionsTables || tableCaption || generatedRegion) return;
        if (hasAttr(open.text, 'data-generated') || classesOf(open.text).includes('glossary-table')) return;

        // A caption is the paragraph applyCaptions puts directly after the table.
        const next = tags[closeIndex + 1];
        const between = next ? masked.slice(close.end, next.start) : '';
        if (next && !next.closing && next.name === 'p' && !between.trim() && classesOf(next.text).includes('caption-table')) return;

        const firstCell = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]\s*>/i.exec(html.slice(open.end, close.start));
        const label = firstCell ? textOf(firstCell[1]) : '';
        report(open.start, 'uncaptioned-table',
            `Table without a caption (first cell ${label ? quote(label) : '(empty)'}) in a document that captions other tables; add a "Table: …" paragraph after it`);
    }

    function checkLink(tag: Tag, index: number): void {
        const href = attrOf(tag.text, 'href');
        const close = tags.slice(index + 1).find(t => t.closing && t.name === 'a');
        const inner = html.slice(tag.end, close ? close.start : tag.end);
        const text  = textOf(inner);
        const hasContent = !!text || NON_TEXT_CONTENT.test(inner);

        const destination = href === null ? '' : decodeEntities(href).trim();
        if (!destination || destination === '#') {
            // `<a id="x"></a>` and `<a name="x">` are targets, not links.
            if (href === null && (hasAttr(tag.text, 'id') || hasAttr(tag.text, 'name'))) return;
            const detail = href === null ? 'no href' : `href=${quote(destination)}`;
            report(tag.start, 'empty-link',
                `Link with no destination${text ? `: ${quote(text)}` : ' and no text'} (${detail})`);
            return;
        }

        if (!hasContent) {
            report(tag.start, 'empty-link', `Link to ${quote(destination, 80)} has no text`);
        }

        if (destination.startsWith('#') && !destination.startsWith('#:~:')) {
            const wanted = decodeFragment(destination.slice(1));
            if (!targets.has(wanted) && !targets.has(destination.slice(1))) {
                report(tag.start, 'broken-anchor',
                    `Link to "${destination}"${text ? ` (${quote(text)})` : ''} has no matching id in the document`);
            }
        }
    }
}

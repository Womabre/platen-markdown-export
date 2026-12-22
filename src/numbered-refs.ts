import { attrOf, hasClass, setAttr, tagPattern } from './attributes';
import { escHtml } from './frontmatter';
import { decodeEntities, decodeFragment } from './lint';

/**
 * Numbered references: `[](#fig-pump){.ref}` shows what its target is called,
 * "Figure 3" for a caption or "2.1" for a numbered heading, as a link to it.
 *
 * Nothing is counted here. The label is read out of the target as it was
 * rendered, so a reference cannot show another number than its caption or
 * heading does. That is why this runs after `applyCaptions` and
 * `numberHeadings`, and before the table of contents and the caption indexes
 * are built, which copy the text of a heading or caption that holds a reference.
 */

const REF_CLASS = 'ref';

/** The text of a stretch of HTML, still escaped, so it can go back into HTML. */
function textOf(html: string): string {
    return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

// ── The links ────────────────────────────────────────────────────────────────

interface RefLink {
    tag:   string;
    /** What the author put between the brackets, as rendered. */
    inner: string;
    /** The anchor it points at, decoded; null when the link leaves the document. */
    id:    string | null;
    href:  string;
    start: number;
    end:   number;
}

/**
 * Every `.ref` link, in document order.
 *
 * Found tag by tag and not with one pattern over `<a>…</a>`: a heading wraps its
 * text in an anchor link of its own, so a reference in a heading is an `<a>`
 * inside an `<a>`. Code shows as escaped text by now and holds no tag. A comment
 * can hold one, and is skipped.
 */
function findRefs(html: string): RefLink[] {
    const refs: RefLink[] = [];
    const tagOrComment = new RegExp(`<!--[\\s\\S]*?-->|${tagPattern('a').source}`, 'gi');
    for (const m of html.matchAll(tagOrComment)) {
        const tag = m[0];
        if (tag.startsWith('<!--') || !hasClass(tag, REF_CLASS)) continue;
        const contentStart = m.index + tag.length;
        const contentEnd   = html.indexOf('</a>', contentStart);
        if (contentEnd === -1) continue;
        const href = decodeEntities(attrOf(tag, 'href') ?? '').trim();
        refs.push({
            tag, href,
            inner: html.slice(contentStart, contentEnd).trim(),
            id:    href.startsWith('#') ? decodeFragment(href.slice(1)) : null,
            start: m.index, end: contentEnd,
        });
    }
    return refs;
}

// ── The targets ──────────────────────────────────────────────────────────────

interface Target {
    /** What a reference to it shows, or null when it has nothing to show. */
    label: string | null;
    /** How many elements carry this id. */
    count: number;
}

/** The label inside `inner`, without the full stop captions and appendices end theirs with. */
function labelIn(inner: string, className: string): string | null {
    const span = new RegExp(`<span class="${className}">([\\s\\S]*?)</span>`).exec(inner);
    return span ? textOf(span[1]).replace(/\.$/, '') : null;
}

function collectTargets(html: string): Map<string, Target> {
    const visible = html.replace(/<!--[\s\S]*?-->/g, '');
    const targets = new Map<string, Target>();

    for (const m of visible.matchAll(/<[a-z][^>]*>/gi)) {
        const id = attrOf(m[0], 'id') ?? (/^<a\s/i.test(m[0]) ? attrOf(m[0], 'name') : null);
        if (!id) continue;
        const key  = decodeEntities(id);
        const seen = targets.get(key);
        if (seen) seen.count++;
        else targets.set(key, { label: null, count: 1 });
    }

    // Captions and headings, first one wins: it is where the link leads.
    for (const m of visible.matchAll(/<(p|h[1-6])(\s[^>]*)>([\s\S]*?)<\/\1>/g)) {
        const tag    = `<${m[1]}${m[2]}>`;
        const target = targets.get(decodeEntities(attrOf(tag, 'id') ?? ''));
        if (!target || target.label !== null) continue;
        if (m[1] !== 'p') target.label = labelIn(m[3], 'heading-number') ?? (textOf(m[3]) || null);
        else if (hasClass(tag, 'caption')) target.label = labelIn(m[3], 'caption-label');
    }
    return targets;
}

// ── Problems ─────────────────────────────────────────────────────────────────

/**
 * The ids of `Figure:` and `Table:` paragraphs no caption pass has claimed.
 *
 * `--lint` and `--dry-run` draw no diagram, so the caption under a Mermaid or
 * draw.io fence is still a paragraph when they look. The export makes a
 * numbered figure of it; a reference to it is not a problem.
 */
function waitingCaptions(html: string): Set<string> {
    const ids = new Set<string>();
    const open = tagPattern('p');
    for (let m = open.exec(html); m; m = open.exec(html)) {
        if (!/^\s*(?:Figure|Table):/.test(html.slice(m.index + m[0].length, m.index + m[0].length + 40))) continue;
        const id = attrOf(m[0], 'id');
        if (id) ids.add(decodeEntities(id));
    }
    return ids;
}

export interface RefProblem {
    /** `missing` is the one `--lint` already reports, as `broken-anchor`. */
    kind: 'missing' | 'unlabelled' | 'ambiguous' | 'not-an-anchor';
    message: string;
}

/**
 * What is wrong with a document's references, one entry per anchor.
 *
 * Apart from {@link resolveNumberedRefs} because that runs once per output:
 * `--mode pdf,html` would report everything twice.
 */
export function findRefProblems(html: string, options: { diagramsPending?: boolean } = {}): RefProblem[] {
    const refs = findRefs(html);
    if (!refs.length) return [];
    const targets  = collectTargets(html);
    const waiting  = options.diagramsPending ? waitingCaptions(html) : new Set<string>();
    const problems = new Map<string, RefProblem>();

    for (const { id, href, inner } of refs) {
        if (id === null) {
            // A link out of the document that has its own text is only a link.
            if (inner) continue;
            problems.set(href, { kind: 'not-an-anchor',
                message: `Numbered reference to "${href}" does not start with #, so it points at nothing in this document` });
            continue;
        }
        const target = targets.get(id);
        if (!target) {
            problems.set(href, { kind: 'missing', message: `Numbered reference to "#${id}": no element has that id` });
        } else if (target.label === null) {
            if (waiting.has(id)) continue;
            problems.set(href, { kind: 'unlabelled',
                message: `Numbered reference to "#${id}": the target is neither a caption nor a heading, so it has no number to show` });
        } else if (target.count > 1) {
            problems.set(href, { kind: 'ambiguous',
                message: `Numbered reference to "#${id}": ${target.count} elements have that id, the first one is used` });
        }
    }
    return [...problems.values()];
}

// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * Fills in every `.ref` link: the author's own text first, then the target's
 * label. A heading without a number is referred to by its text. Text that already
 * ends with the label is left as it is: `[Figure 3](#fig-pump){.ref}`, or a page
 * this tool exported and is now given as input.
 *
 * A reference that cannot be resolved keeps the author's text, or shows the
 * anchor it asked for when there is none: a hole in a sentence would hide the
 * mistake from whoever reads the page.
 */
export function resolveNumberedRefs(html: string): string {
    const refs = findRefs(html);
    if (!refs.length) return html;
    const targets = collectTargets(html);

    let out = '';
    let at  = 0;
    for (const ref of refs) {
        const label = ref.id === null ? null : targets.get(ref.id)?.label ?? null;
        let text = ref.inner;
        if (label === null) text ||= escHtml(ref.id === null ? ref.href : `#${ref.id}`);
        // "see figure 3" already says it, in whatever case the sentence wants.
        else if (!` ${textOf(text)}`.toLowerCase().endsWith(` ${label.toLowerCase()}`)) text = [text, label].filter(Boolean).join(' ');
        out += html.slice(at, ref.start) + ref.tag + text;
        at = ref.end;
    }
    return out + html.slice(at);
}

// ── Captions with an id of their own ─────────────────────────────────────────

/**
 * The open tag of a numbered caption.
 *
 * `{#fig-pump}` on the caption line has put the id on the paragraph by now;
 * it is kept, with any class given beside it. Without one the caption gets the
 * generated `figure-3`, stepped aside when the author gave that very id to
 * another caption.
 */
export function captionTag(kind: 'table' | 'figure', n: number, attrs: string, authorIds: ReadonlySet<string>): string {
    const written = `<p${attrs}>`;
    const id      = attrOf(written, 'id');
    if (id !== null) {
        const classes = ['caption', `caption-${kind}`, attrOf(written, 'class') ?? ''].filter(Boolean).join(' ');
        return setAttr(setAttr(written, 'id', id), 'class', classes);
    }
    let generated = `${kind}-${n}`;
    while (authorIds.has(generated)) generated += '-1';
    return `<p class="caption caption-${kind}" id="${generated}">`;
}

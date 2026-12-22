/**
 * Redline between revisions: compares an earlier revision of a document's
 * Markdown body with the current one and returns the current body carrying
 * revision marks, ready for the normal Markdown pipeline.
 *
 * The output is Markdown, not HTML, so every renderer downstream (includes,
 * variables, diagrams, captions, the rebuilt TOC) still runs on it. That puts
 * one rule above all others here: **deleted content must stay inert**. A deleted
 * heading would otherwise still be a heading (and reach the TOC and the
 * numbering), a deleted `[!include]` would still be expanded, a deleted
 * `Table:` line would still take a caption number. Deleted text is therefore
 * rewritten into something that only *shows* what was there: a deleted thing
 * is always the TEXT of what it was. It never reads a file, fetches a URL,
 * renders a diagram or formula, opens or closes an element, takes an id or a
 * class, or creates a footnote. Deleted prose keeps its emphasis and code
 * spans; every other inline construct is shown as its escaped Markdown
 * (`neutralise`). A deleted fence, formula, code block or rule is a plain code
 * block with no language; a deleted HTML block is its source in one; a deleted
 * container, admonition or HTML wrapper shows its opening line as struck text
 * and keeps none of it. Fidelity on the deleted side is the price of that.
 * The fence of such a code block is not trusted to protect it: the pipeline's
 * raw passes skip a fence only at up to 3 columns of indentation, and a deleted
 * block keeps the indentation of the frame it was in. So every line in it that
 * a raw pass would act on (`[!include]`, `[!approvals]`, any `[!…]`, an
 * abbreviation definition) gets a zero-width word joiner after its first
 * character, and reads the same (`inertCodeBlock`).
 *
 * A block left open at the end of a document (a fence, a formula, a comment, a
 * `:::` container, a raw `<script>`/`<pre>`/`<style>`/`<textarea>`) gets its
 * closer appended where the redline writes it, so it cannot swallow the
 * wrappers and blocks the redline puts after it (`missingCloser`).
 *
 * Shape of the work:
 *  1. Both bodies are parsed into a light block tree: leaves (paragraph,
 *     heading, table, fence, …) and frames that hold children (`:::`
 *     containers, `!!!` admonitions, `<details>`-style HTML wrappers,
 *     blockquotes, list items). A frame's children are parsed from its content
 *     with the frame's own indentation or prefix removed, and put back on output.
 *  2. Each sequence of siblings is diffed with an LCS on whole blocks; the
 *     blocks between two matches are paired when they are similar enough, and a
 *     pair is compared inside (words for prose, rows for tables, items for
 *     lists, children for frames).
 *  3. Every block that was added, removed or changed is put inside a
 *     `<div class="rev-added|rev-removed|rev-changed">` wrapper, which
 *     `REDLINE_CSS` turns into a change bar. A list item carries the class on
 *     its own `<li>` instead (markdown-it-attrs), so a changed item does not turn
 *     a tight list loose.
 *
 * Inserted and deleted text use the raw `<ins>` and `<del>` tags, which the
 * themes tint; `++x++` renders `<ins class="md-plain">`, deliberately untinted.
 */
import { escHtml } from './frontmatter';
import { literal } from './strings';
import { REVIEW_MARK_SOURCE } from './review-syntax';

export interface RedlineStats { added: number; removed: number; changed: number }
export interface RedlineResult { body: string; stats: RedlineStats }
export interface RedlineLabels { heading: string; added: string; removed: string; changed: string; comparedWith: string }

// ── Block tree ────────────────────────────────────────────────────────────────

type LeafType =
    | 'paragraph' | 'figure' | 'heading' | 'fence' | 'math' | 'code' | 'table' | 'html' | 'comment'
    | 'hr' | 'directive' | 'footnote' | 'abbr' | 'linkref' | 'review';

interface Leaf {
    kind: 'leaf';
    type: LeafType;
    /** The block's own lines, relative to its parent's content (no caption). */
    body: string[];
    /** A `Table:` / `Figure:` paragraph that numbers this block; kept with it so they never separate. */
    caption?: Leaf;
    /** Blank lines before the block. */
    gap: number;
    /** Every line of the block as written, caption included. */
    src: string[];
}

type FrameType = 'container' | 'admonition' | 'htmlblock' | 'blockquote' | 'item';

interface Frame {
    kind: 'frame';
    type: FrameType;
    /** Opening lines (`::: note`, `!!! tip "x"`, `<details>…`), in the parent's coordinates. */
    head: string[];
    /** Closing lines (`:::`, `</details>`). */
    tail: string[];
    children: Node[];
    /** Blank lines between the last child and the tail. */
    tailGap: number;
    /** A container's name (`note`, `landscape`); '' otherwise. */
    name: string;
    /** A list item's first-line prefix (`- `, `  1. `), its continuation pad, and a task box (`[ ] `). */
    marker: string;
    pad: string;
    task: string;
    gap: number;
    src: string[];
}

interface List {
    kind: 'list';
    ordered: boolean;
    items: Frame[];
    gap: number;
    src: string[];
}

type Node = Leaf | Frame | List;

// ── Line patterns ─────────────────────────────────────────────────────────────

const BLANK_RE        = /^[ \t]*$/;
const FENCE_RE        = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MATH_FENCE_RE   = /^ {0,3}\$\$/;
const CONTAINER_RE    = /^ {0,3}(:{3,})[ \t]*(\S.*)?$/;
const ADMONITION_RE   = /^ {0,3}!!![ \t]+\w+/;
const ATX_RE          = /^( {0,3}#{1,6})(?:[ \t]+|$)(.*)$/;
const SETEXT_RE       = /^ {0,3}(=+|-+)[ \t]*$/;
const HR_RE           = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE        = /^ {0,3}>/;
const LIST_RE         = /^( {0,3})([-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
const FOOTNOTE_RE     = /^ {0,3}\[\^[^\]\s]+\]:/;
const ABBR_RE         = /^\*\[[^\]]+\]:/;
const LINKREF_RE      = /^ {0,3}\[(?![\^!])[^\]]+\]:[ \t]*\S/;
const DIRECTIVE_RE    = /^[ \t]*(?:\[!include\]\(.*\)|\[!approvals\])[ \t]*$/i;
/** A trimmed delimiter row's characters, as markdown-it's table rule allows them. */
const TABLE_DELIM_RE  = /^[|:-][|:\-\s]*$/;
const CAPTION_RE      = /^(?:Table|Figure):\s/;
const TASK_RE         = /^\[[ xX]\][ \t]/;
/** Where `applyCaptions` (markdown-extras.ts) looks for a caption: after these. */
const CAPTIONABLE     = new Set<LeafType>(['table', 'figure', 'fence', 'math']);
/** Blocks that render nothing in the body; their changes get no wrapper and no count. */
const INVISIBLE       = new Set<LeafType>(['comment', 'linkref']);

/** HTML block starts that may interrupt a paragraph (CommonMark types 1–6). */
const HTML_INTERRUPT_RE = new RegExp(
    '^ {0,3}<(?:!--|\\?|![A-Za-z]|!\\[CDATA\\[|/?(?:script|pre|style|textarea|address|article|aside|base|basefont|'
    + 'blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|'
    + 'form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|'
    + 'optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\\s/>]|$))',
    'i',
);
/** CommonMark type 7: one complete open or close tag alone on its line. */
const HTML_LONE_TAG_RE =
    /^ {0,3}(?:<[A-Za-z][\w-]*(?:\s+[^\s"'=<>`/]+(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][\w-]*\s*>)[ \t]*$/;
/** HTML that wraps Markdown between its open and close lines, and is parsed as a frame. */
const HTML_FRAME_RE = /^ {0,3}<(details|div|section|aside|article|figure|center)\b[^>]*>/i;

/** A review mark (`{>> … <<}`, `{++ … ++}`, …), matched whole at `lastIndex`. */
const REVIEW_MARK_RE = new RegExp(REVIEW_MARK_SOURCE, 'y');

const isBlank = (line: string): boolean => BLANK_RE.test(line);

/** Leading indentation in columns, with a tab advancing to the next multiple of four. */
function indentOf(line: string): number {
    let col = 0;
    for (const ch of line) {
        if (ch === ' ') col++;
        else if (ch === '\t') col += 4 - (col % 4);
        else break;
    }
    return col;
}

/** Removes `cols` columns of leading indentation (tabs expanded), or all of it when there is less. */
function deindent(line: string, cols: number): string {
    let col = 0;
    let i = 0;
    while (i < line.length && col < cols) {
        if (line[i] === ' ') col++;
        else if (line[i] === '\t') col += 4 - (col % 4);
        else break;
        i++;
    }
    return ' '.repeat(Math.max(0, col - cols)) + line.slice(i);
}

function isFenceOpen(line: string): boolean {
    const m = FENCE_RE.exec(line);
    // A backtick fence's info string may not contain a backtick (CommonMark 4.5).
    return !!m && !(m[1][0] === '`' && m[2].includes('`'));
}

/**
 * Whether a pipe table starts at `lines[i]`, by markdown-it's own rule: a
 * header with a `|`, then a delimiter row of `:?-+:?` cells, with as many
 * cells as the header. `a | b` over a bare `---` is a setext heading.
 */
function isTableStart(lines: string[], i: number, to: number): boolean {
    if (i + 1 >= to) return false;
    const header = lines[i];
    const delim = lines[i + 1];
    if (!header.includes('|') || indentOf(header) >= 4 || indentOf(delim) >= 4) return false;
    const d = delim.trim();
    if (d.length < 2 || !TABLE_DELIM_RE.test(d) || /^-\s/.test(d)) return false;
    const cells = d.split('|');
    let aligns = 0;
    for (let k = 0; k < cells.length; k++) {
        const cell = cells[k].trim();
        if (!cell) {
            if (k === 0 || k === cells.length - 1) continue;
            return false;
        }
        if (!/^:?-+:?$/.test(cell)) return false;
        aligns++;
    }
    return aligns > 0 && tableCells(header).length === aligns;
}

/** The list item start on `line`, or null. Thematic breaks (`- - -`) are not items. */
function listItemStart(line: string): { markerEnd: number; ordered: boolean; style: string } | null {
    if (HR_RE.test(line)) return null;
    const m = LIST_RE.exec(line);
    if (!m) return null;
    const ordered = /\d/.test(m[2]);
    return { markerEnd: m[0].length, ordered, style: ordered ? m[2].slice(-1) : m[2] };
}

/** Whether `line` starts a block that ends a paragraph running into it (so it is not lazy continuation). */
function interruptsParagraph(line: string): boolean {
    if (ATX_RE.test(line) || isFenceOpen(line) || QUOTE_RE.test(line) || HR_RE.test(line)) return true;
    if (HTML_INTERRUPT_RE.test(line) || CONTAINER_RE.test(line) || ADMONITION_RE.test(line)) return true;
    if (MATH_FENCE_RE.test(line) || DIRECTIVE_RE.test(line) || FOOTNOTE_RE.test(line) || ABBR_RE.test(line)) return true;
    const item = listItemStart(line);
    return !!item && !isBlank(line.slice(item.markerEnd));
}

// ── Parser ────────────────────────────────────────────────────────────────────

interface ParsedSeq { nodes: Node[]; end: number; trailingGap: number; stopped: boolean }

/**
 * Lines that end the blocks being parsed. `block` ends them only where a new
 * block could start (an HTML wrapper's closing tag). `raw` ends them anywhere,
 * even inside a fence, a formula or a comment: markdown-it-container finds a
 * container's closing marker by scanning raw lines, so that is where its
 * content ends, whatever is open inside it.
 */
interface Stops { block?: (line: string) => boolean; raw?: (line: string) => boolean }
type Stop = Stops | undefined;

const stopsAt = (stop: Stop, line: string): boolean => !!(stop?.raw?.(line) || stop?.block?.(line));
const rawStopsAt = (stop: Stop, line: string): boolean => !!stop?.raw?.(line);

/**
 * How deep frames may nest before the comparison gives up on structure. The
 * renderer (markdown-it's `maxNesting`) stops nesting at 100 too, and every
 * level copies the lines below it, so deeper input only costs time.
 */
const MAX_PARSE_DEPTH = 100;

/** Thrown when a body nests deeper than `MAX_PARSE_DEPTH`; `redlineBody` falls back to removed + added. */
class TooDeep extends Error {}

let parseDepth = 0;

/** A list item's marker, or an admonition's opener, after its indentation. */
const NESTING_MARKER_RE = /^([ \t]*)(?:([-*+]|\d{1,9}[.)])(?=[ \t]|$)|!!![ \t])/;

/** The column a run of spaces and tabs reaches, a tab stopping at the next multiple of 4. */
function columnOf(ws: string): number {
    let col = 0;
    for (const ch of ws) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
    return col;
}

/**
 * Refuses, in linear time, a body that nests deeper than `MAX_PARSE_DEPTH`
 * through indentation: each level of the parse re-reads the lines below it, so
 * a list or admonitions nested thousands deep would take minutes before the
 * parse itself reached depth 100. Only real nesting counts: the `>` of a
 * blockquote, and the list items and admonitions still open (a stack of their
 * content columns, closed by a line indented less). Bare indentation, however
 * deep, is code or padding and is no nesting. Fenced lines are skipped.
 */
function assertShallow(lines: readonly string[]): void {
    let fence: { char: string; len: number } | null = null;
    const open: number[] = [];
    for (const line of lines) {
        if (fence) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
            if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
            continue;
        }
        if (isFenceOpen(line)) {
            const opener = FENCE_RE.exec(line)!;
            fence = { char: opener[1][0], len: opener[1].length };
            continue;
        }
        if (isBlank(line)) continue;
        const quotes = (/^(?:[ \t]*>)*/.exec(line)![0].match(/>/g) ?? []).length;
        if (quotes === 0) {
            const marker = NESTING_MARKER_RE.exec(line);
            const col = columnOf(marker ? marker[1] : /^[ \t]*/.exec(line)![0]);
            while (open.length && col < open[open.length - 1]) open.pop();
            if (marker) open.push(col + (marker[2] ? marker[2].length + 1 : 4));
        }
        if (quotes + open.length > MAX_PARSE_DEPTH) throw new TooDeep();
    }
}

function leaf(type: LeafType, body: string[]): Leaf {
    return { kind: 'leaf', type, body, gap: 0, src: body };
}

function frame(type: FrameType, src: string[], fields: Partial<Frame>): Frame {
    return {
        kind: 'frame', type, head: [], tail: [], children: [], tailGap: 0,
        name: '', marker: '', pad: '', task: '', gap: 0, src, ...fields,
    };
}

/**
 * Parses `lines[from, to)` into sibling blocks, stopping before a line `stop`
 * accepts (a frame's closing line). Blank lines become the next block's `gap`.
 */
function parseBlocks(lines: string[], from: number, to: number, stop?: Stop): ParsedSeq {
    if (parseDepth >= MAX_PARSE_DEPTH) throw new TooDeep();
    parseDepth++;
    try {
        return parseSiblings(lines, from, to, stop);
    } finally {
        parseDepth--;
    }
}

function parseSiblings(lines: string[], from: number, to: number, stop: Stop): ParsedSeq {
    const nodes: Node[] = [];
    let gap = 0;
    let i = from;
    while (i < to) {
        const line = lines[i];
        if (isBlank(line)) { gap++; i++; continue; }
        if (stopsAt(stop, line)) return { nodes, end: i, trailingGap: gap, stopped: true };

        const { node, next } = parseOne(lines, i, to, stop);
        node.gap = gap;
        gap = 0;
        i = next;

        const prev = nodes[nodes.length - 1];
        if (node.kind === 'leaf' && node.type === 'paragraph' && CAPTION_RE.test(node.body[0])
            && prev?.kind === 'leaf' && CAPTIONABLE.has(prev.type) && !prev.caption) {
            prev.caption = node;
            prev.src = [...prev.body, ...blanks(node.gap), ...node.body];
            continue;
        }
        nodes.push(node);
    }
    return { nodes, end: to, trailingGap: gap, stopped: false };
}

function blanks(n: number): string[] {
    return Array.from({ length: n }, () => '');
}

/** Parses the one block that starts at `lines[i]` (non-blank). */
function parseOne(lines: string[], i: number, to: number, stop: Stop): { node: Node; next: number } {
    const line = lines[i];
    const take = (type: LeafType, next: number) => ({ node: leaf(type, lines.slice(i, next)), next });

    const review = reviewBlockEnd(lines, i, to, stop);
    if (review !== null) return take('review', review);

    if (isFenceOpen(line)) {
        const open = FENCE_RE.exec(line)!;
        let j = i + 1;
        while (j < to && !rawStopsAt(stop, lines[j])) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j++]);
            if (close && close[1][0] === open[1][0] && close[1].length >= open[1].length) break;
        }
        return take('fence', j);
    }

    if (MATH_FENCE_RE.test(line)) {
        if (line.trim().length > 2 && line.trim().slice(2).includes('$$')) return take('math', i + 1);
        let j = i + 1;
        while (j < to && !rawStopsAt(stop, lines[j])) {
            if (lines[j++].includes('$$')) break;
        }
        return take('math', j);
    }

    if (indentOf(line) >= 4) {
        let j = i + 1;
        let last = i;
        while (j < to && (isBlank(lines[j]) || indentOf(lines[j]) >= 4)) {
            if (!isBlank(lines[j])) last = j;
            j++;
        }
        return take('code', last + 1);
    }

    const container = CONTAINER_RE.exec(line);
    if (container) {
        if (!container[2]) return take('paragraph', i + 1);         // a stray closing fence
        const closeRe = new RegExp(`^ {0,3}:{${container[1].length},}[ \\t]*$`);
        // An enclosing container's marker ends this one too, unclosed: markdown-it
        // found the outer closer first and cut this container's content there.
        const outer = stop?.raw;
        const inner = parseBlocks(lines, i + 1, to, { raw: l => !!outer?.(l) || closeRe.test(l) });
        const closed = inner.stopped && !outer?.(lines[inner.end]) && closeRe.test(lines[inner.end]);
        const next  = closed ? inner.end + 1 : inner.end;
        return {
            node: frame('container', lines.slice(i, next), {
                head: [line], tail: closed ? [lines[inner.end]] : [],
                children: inner.nodes, tailGap: inner.trailingGap, name: container[2].trim().split(/\s+/)[0],
            }),
            next,
        };
    }

    if (ADMONITION_RE.test(line)) {
        let j = i + 1;
        let last = i;
        while (j < to && (isBlank(lines[j]) || indentOf(lines[j]) >= 4)) {
            if (!isBlank(lines[j])) last = j;
            j++;
        }
        const body  = lines.slice(i + 1, last + 1).map(l => isBlank(l) ? '' : deindent(l, 4));
        const inner = parseBlocks(body, 0, body.length);
        return {
            node: frame('admonition', lines.slice(i, last + 1), { head: [line], children: inner.nodes, tailGap: inner.trailingGap }),
            next: last + 1,
        };
    }

    const htmlFrame = HTML_FRAME_RE.exec(line);
    if (htmlFrame) {
        const tag = htmlFrame[1].toLowerCase();
        let headEnd = i + 1;
        while (headEnd < to && !isBlank(lines[headEnd]) && !rawStopsAt(stop, lines[headEnd])) headEnd++;
        const headText = lines.slice(i, headEnd).join('\n');
        if (!new RegExp(`</${tag}\\s*>`, 'i').test(headText)) {
            const closeRe = new RegExp(`^ {0,3}</${tag}\\s*>[ \\t]*$`, 'i');
            const inner = parseBlocks(lines, headEnd, to, { block: l => closeRe.test(l) || !!stop?.block?.(l), raw: stop?.raw });
            if (inner.stopped && closeRe.test(lines[inner.end])) {
                return {
                    node: frame('htmlblock', lines.slice(i, inner.end + 1), {
                        head: lines.slice(i, headEnd), tail: [lines[inner.end]],
                        children: inner.nodes, tailGap: inner.trailingGap, name: tag,
                    }),
                    next: inner.end + 1,
                };
            }
        }
        // No closing line of its own: an ordinary HTML block.
    }

    if (HTML_INTERRUPT_RE.test(line) || HTML_LONE_TAG_RE.test(line)) {
        let j = i + 1;
        const rawEnd = /^ {0,3}<(script|pre|style|textarea)\b/i.exec(line);
        if (/^ {0,3}<!--/.test(line)) {
            // The comment ends at the first `-->` after its own `<!--`.
            const after = line.indexOf('<!--') + 4;
            j = scanTo(lines, i, to, stop, (l, k) => l.includes('-->', k === i ? after : 0));
        } else if (rawEnd) {
            const endRe = new RegExp(`</${rawEnd[1]}>`, 'i');
            j = scanTo(lines, i, to, stop, l => endRe.test(l));
        } else {
            while (j < to && !isBlank(lines[j]) && !rawStopsAt(stop, lines[j])) j++;
        }
        const body = lines.slice(i, j);
        // A comment only when the block is one comment and nothing else:
        // `<!-- a --> text <!-- b -->` shows its text.
        const onlyComment = /^\s*<!--(?:(?!-->)[\s\S])*-->\s*$/.test(body.join('\n'));
        return { node: leaf(onlyComment ? 'comment' : 'html', body), next: j };
    }

    const atx = ATX_RE.exec(line);
    if (atx) return take('heading', i + 1);

    if (HR_RE.test(line)) return take('hr', i + 1);

    if (QUOTE_RE.test(line)) {
        let j = i + 1;
        while (j < to && !isBlank(lines[j]) && !stopsAt(stop, lines[j])
            && (QUOTE_RE.test(lines[j]) || !interruptsParagraph(lines[j]))) j++;
        const body  = lines.slice(i, j).map(l => QUOTE_RE.test(l) ? l.replace(/^ {0,3}> ?/, '') : l.trimStart());
        const inner = parseBlocks(body, 0, body.length);
        return { node: frame('blockquote', lines.slice(i, j), { children: inner.nodes, tailGap: inner.trailingGap }), next: j };
    }

    if (listItemStart(line)) return parseList(lines, i, to, stop);

    if (FOOTNOTE_RE.test(line)) {
        let j = i + 1;
        let last = i;
        while (j < to) {
            if (isBlank(lines[j])) {
                let k = j;
                while (k < to && isBlank(lines[k])) k++;
                if (k < to && indentOf(lines[k]) >= 4) { j = k; continue; }
                break;
            }
            if (indentOf(lines[j]) < 4 && interruptsParagraph(lines[j])) break;
            last = j++;
        }
        return take('footnote', last + 1);
    }

    if (ABBR_RE.test(line)) return take('abbr', i + 1);
    if (LINKREF_RE.test(line)) return take('linkref', i + 1);
    if (DIRECTIVE_RE.test(line)) return take('directive', i + 1);

    if (isTableStart(lines, i, to)) {
        let j = i + 2;
        while (j < to && !isBlank(lines[j]) && !stopsAt(stop, lines[j]) && !interruptsParagraph(lines[j])) j++;
        return take('table', j);
    }

    // A paragraph, or a setext heading when an underline ends it.
    let j = i + 1;
    while (j < to) {
        const l = lines[j];
        if (isBlank(l) || stopsAt(stop, l)) break;
        if (SETEXT_RE.test(l)) return take('heading', j + 1);
        if (interruptsParagraph(l) || isTableStart(lines, j, to)) break;
        j++;
    }
    const para = leaf('paragraph', lines.slice(i, j));
    if (isFigure(para.body.join('\n'))) para.type = 'figure';
    return { node: para, next: j };
}

/**
 * The end (exclusive) of a review mark that starts at `lines[i]`, runs over
 * more than one line and has those lines to itself, or null. Such a mark may
 * hold whole blocks, so it is compared as one: a wrapper written between its
 * delimiters would be read as part of what it marks.
 */
function reviewBlockEnd(lines: string[], i: number, to: number, stop: Stop): number | null {
    if (!/^ {0,3}\{(?:>>|==|\+\+|--|~~)/.test(lines[i])) return null;
    const text = lines.slice(i, to).join('\n');
    REVIEW_MARK_RE.lastIndex = text.indexOf('{');
    const mark = REVIEW_MARK_RE.exec(text)?.[0];
    if (!mark?.includes('\n')) return null;
    const after = text.slice(text.indexOf('{') + mark.length);
    if (!/^[ \t]*(?:\n|$)/.test(after)) return null;
    const end = i + mark.split('\n').length;
    for (let k = i; k < end; k++) if (rawStopsAt(stop, lines[k])) return null;
    return end;
}

/**
 * The end (exclusive) of a raw block that starts at `lines[i]` and ends on the
 * line `ends` accepts, or where a raw stop cuts it, or at `to`.
 */
function scanTo(lines: string[], i: number, to: number, stop: Stop, ends: (line: string, k: number) => boolean): number {
    for (let k = i; k < to; k++) {
        if (k > i && rawStopsAt(stop, lines[k])) return k;
        if (ends(lines[k], k)) return k + 1;
    }
    return to;
}

/** A paragraph that is one image (or one linked image) and nothing else: what `applyCaptions` calls a figure. */
function isFigure(text: string): boolean {
    const atoms = tokenize(text).toks.map(t => t.atom).filter(a => !/^\{[^}]*\}$/.test(a));
    return atoms.length === 1 && /^(?:\[)?!\[/.test(atoms[0]);
}

/** Parses a run of list items of one kind (same bullet, or same ordered delimiter). */
function parseList(lines: string[], start: number, to: number, stop: Stop): { node: Node; next: number } {
    const first = listItemStart(lines[start])!;
    const items: Frame[] = [];
    let i = start;
    let gap = 0;
    let end = start;

    while (i < to) {
        const item = listItemStart(lines[i]);
        if (!item || item.ordered !== first.ordered || item.style !== first.style) break;

        const line   = lines[i];
        const after  = line.slice(item.markerEnd);
        const spaces = indentOf(after);
        // Content more than four columns past the marker is an indented code block:
        // the content offset is then one column past the marker (CommonMark 5.2).
        const width  = isBlank(after) || spaces > 4 ? item.markerEnd + 1 : item.markerEnd + spaces;
        const marker = line.slice(0, item.markerEnd) + ' '.repeat(width - item.markerEnd);

        const rel: string[] = [isBlank(after) ? '' : deindent(after, width - item.markerEnd)];
        let j = i + 1;
        let last = i;
        let pending = 0;
        while (j < to) {
            const l = lines[j];
            if (isBlank(l)) { pending++; j++; continue; }
            if (stopsAt(stop, l)) break;
            if (indentOf(l) >= width) {
                rel.push(...blanks(pending), deindent(l, width));
            } else if (pending === 0 && !isBlank(rel[rel.length - 1]) && !interruptsParagraph(l) && !listItemStart(l)) {
                rel.push(l.trimStart());                                   // lazy continuation
            } else {
                break;
            }
            pending = 0;
            last = j++;
        }

        let task = '';
        const box = TASK_RE.exec(rel[0]);
        if (box) { task = box[0]; rel[0] = rel[0].slice(task.length); }

        const inner = parseBlocks(rel, 0, rel.length);
        items.push(frame('item', lines.slice(i, last + 1), {
            children: inner.nodes, tailGap: inner.trailingGap, marker, pad: ' '.repeat(width), task, gap,
        }));
        end = last + 1;

        let k = end;
        while (k < to && isBlank(lines[k])) k++;
        if (k >= to || stopsAt(stop, lines[k])) break;
        gap = k - end;
        i = k;
    }

    return {
        node: { kind: 'list', ordered: first.ordered, items, gap: 0, src: lines.slice(start, end) },
        next: end,
    };
}

// ── Inline tokens ─────────────────────────────────────────────────────────────

/** One unit of a word diff: an atom (word or whole inline construct) and the whitespace after it. */
interface Tok { atom: string; ws: string }

/** Characters at which an inline construct may begin inside a run of non-space text. */
const ATOM_START = new Set(['`', '$', '<', '[', '!', '{', '*', '_', '~', '=', '+', '^']);

const STICKY_ATOMS: RegExp[] = [
    REVIEW_MARK_RE,                                                                // review mark
    /\$\$[\s\S]+?\$\$/y,                                                           // display math
    /<!--[\s\S]*?-->/y,                                                            // comment
    /<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^\s<>]*>/y,                                    // autolink
    /<\/?[A-Za-z][\w-]*(?:\s+[^\s"'=<>`/]+(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/y, // HTML tag
    /\{[^{}\n]*\}/y,                                                               // attribute block
    /(\*\*|__|~~|==|\+\+)(?=\S)[\s\S]*?\S\1/y,                                     // paired emphasis
    /\*(?=[^\s*])[^*\n]*?[^\s*]\*(?!\*)|\*[^\s*]\*/y,                              // *em*
    /\^[^\s^]+\^/y,                                                                // ^sup^
    /~[^\s~]+~/y,                                                                  // ~sub~
];

/** Index of the bracket that closes the one at `open`, honouring escapes and nesting; -1 if none. */
function closingBracket(text: string, open: number, o: string, c: string): number {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\') { i++; continue; }
        if (ch === o) depth++;
        else if (ch === c && --depth === 0) return i;
    }
    return -1;
}

/** A code span, link, image, reference or other inline construct starting at `pos`, or null. */
function matchAtom(text: string, pos: number): string | null {
    const ch = text[pos];
    if (ch === '`') {
        const run = /`+/y;
        run.lastIndex = pos;
        const n = run.exec(text)![0].length;
        const close = new RegExp(`(?<!\`)\`{${n}}(?!\`)`, 'g');
        close.lastIndex = pos + n;
        const m = close.exec(text);
        return m ? text.slice(pos, m.index + n) : null;
    }
    if (ch === '[' || (ch === '!' && text[pos + 1] === '[')) {
        const open = ch === '!' ? pos + 1 : pos;
        const close = closingBracket(text, open, '[', ']');
        if (close < 0) return null;
        let end = close + 1;
        if (text[end] === '(' || text[end] === '[') {
            const after = closingBracket(text, end, text[end], text[end] === '(' ? ')' : ']');
            if (after >= 0) end = after + 1;
        }
        // `{.ref}`, `{.page-ref}`, `{style=…}` right after a link or image belong
        // to it: a mark put between the two would leave the braces as text.
        if (end > close + 1) end += /^\{[^{}\n]*\}/.exec(text.slice(end))?.[0].length ?? 0;
        return text.slice(pos, end);
    }
    if (ch === '$' && text[pos + 1] !== '$') return inlineMath(text, pos);
    if (ch === '_') {
        // Intraword underscores (snake_case) are not emphasis.
        if (pos > 0 && /[A-Za-z0-9]/.test(text[pos - 1])) return null;
        const m = /(?:__(?=\S)[\s\S]*?\S__|_(?=[^\s_])[^_\n]*?[^\s_]_|_[^\s_]_)(?![A-Za-z0-9])/y;
        m.lastIndex = pos;
        return m.exec(text)?.[0] ?? null;
    }
    for (const re of STICKY_ATOMS) {
        re.lastIndex = pos;
        const m = re.exec(text);
        if (m) return m[0];
    }
    return null;
}

/**
 * Inline math at `pos`, by @traptitech/markdown-it-katex's own rule: the
 * opening `$` is not followed by a space or tab; the formula ends at the next
 * unescaped `$`, which is not preceded by a space or tab nor followed by a
 * digit. A line break inside is fine, so a formula can cross a soft break.
 */
export function inlineMath(text: string, pos: number): string | null {
    const next = text[pos + 1];
    if (next === undefined || next === ' ' || next === '\t') return null;
    let close = pos + 1;
    while ((close = text.indexOf('$', close)) !== -1) {
        let p = close - 1;
        while (text[p] === '\\') p--;
        if ((close - p) % 2 === 1) break;
        close++;
    }
    if (close === -1 || close === pos + 1) return null;
    const before = text[close - 1];
    if (before === ' ' || before === '\t' || /[0-9]/.test(text[close + 1] ?? '')) return null;
    return text.slice(pos, close + 1);
}

/** Splits inline Markdown into atoms that a word diff may move but never cut. */
function tokenize(text: string): { lead: string; toks: Tok[] } {
    const lead = /^\s*/.exec(text)![0];
    const toks: Tok[] = [];
    let pos = lead.length;
    while (pos < text.length) {
        let atom = matchAtom(text, pos);
        if (atom === null) {
            let end = pos;
            while (end < text.length && !/\s/.test(text[end])) {
                if (end > pos && ATOM_START.has(text[end]) && matchAtom(text, end) !== null) break;
                end += text[end] === '\\' ? 2 : 1;
            }
            atom = text.slice(pos, Math.min(end, text.length));
        }
        pos += atom.length;
        const ws = /\s*/y;
        ws.lastIndex = pos;
        const space = ws.exec(text)![0];
        pos += space.length;
        toks.push({ atom, ws: space });
    }
    return { lead, toks };
}

// ── Diff ──────────────────────────────────────────────────────────────────────

/** A stretch at most this many DP cells is aligned exactly; a larger one is first split at anchors. */
const MAX_LCS_CELLS = 4_000_000;
/** How many times a too-large stretch is split at unique anchors before the greedy fallback takes it. */
const MAX_ANCHOR_DEPTH = 8;

type Pairs = Array<[number, number]>;

/**
 * Index pairs of a common subsequence of `a` and `b` (equal strings), in
 * order. Exact (longest) whenever the part left after trimming the common
 * prefix and suffix fits in `MAX_LCS_CELLS`. A larger part is first split at
 * the elements that occur exactly once on each side (patience diff), and a
 * part that still has no such anchor is matched greedily. So an element that
 * is equal on both sides is aligned at any size, never reported as replaced.
 */
function lcs(a: readonly string[], b: readonly string[]): Pairs {
    const ids = new Map<string, number>();
    const id = (s: string): number => {
        let v = ids.get(s);
        if (v === undefined) { v = ids.size; ids.set(s, v); }
        return v;
    };
    const x = Int32Array.from(a, id);
    const y = Int32Array.from(b, id);
    const pairs: Pairs = [];
    align(x, y, 0, x.length, 0, y.length, pairs, 0);
    return pairs;
}

function align(x: Int32Array, y: Int32Array, a0: number, a1: number, b0: number, b1: number, out: Pairs, depth: number): void {
    while (a0 < a1 && b0 < b1 && x[a0] === y[b0]) out.push([a0++, b0++]);
    let tail = 0;
    while (a1 - tail > a0 && b1 - tail > b0 && x[a1 - 1 - tail] === y[b1 - 1 - tail]) tail++;
    const aEnd = a1 - tail;
    const bEnd = b1 - tail;
    const n = aEnd - a0;
    const m = bEnd - b0;

    if (n > 0 && m > 0) {
        if (n * m <= MAX_LCS_CELLS) {
            exactAlign(x, y, a0, aEnd, b0, bEnd, out);
        } else {
            const anchors = depth < MAX_ANCHOR_DEPTH ? uniqueAnchors(x, y, a0, aEnd, b0, bEnd) : [];
            if (anchors.length) {
                let pa = a0;
                let pb = b0;
                for (const [ai, bi] of anchors) {
                    align(x, y, pa, ai, pb, bi, out, depth + 1);
                    out.push([ai, bi]);
                    pa = ai + 1;
                    pb = bi + 1;
                }
                align(x, y, pa, aEnd, pb, bEnd, out, depth + 1);
            } else {
                greedyAlign(x, y, a0, aEnd, b0, bEnd, out);
            }
        }
    }
    for (let k = 0; k < tail; k++) out.push([aEnd + k, bEnd + k]);
}

/** The longest common subsequence of `x[a0,a1)` and `y[b0,b1)`, by dynamic programming. */
function exactAlign(x: Int32Array, y: Int32Array, a0: number, a1: number, b0: number, b1: number, out: Pairs): void {
    const n = a1 - a0;
    const m = b1 - b0;
    const w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i * w + j] = x[a0 + i] === y[b0 + j]
                ? dp[(i + 1) * w + j + 1] + 1
                : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
        }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (x[a0 + i] === y[b0 + j]) { out.push([a0 + i, b0 + j]); i++; j++; }
        else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
        else j++;
    }
}

/** The elements occurring exactly once on each side, kept in an order both sides agree on (longest increasing run). */
function uniqueAnchors(x: Int32Array, y: Int32Array, a0: number, a1: number, b0: number, b1: number): Pairs {
    const seen = new Map<number, { a: number; b: number; inA: number; inB: number }>();
    for (let i = a0; i < a1; i++) {
        const s = seen.get(x[i]);
        if (s) s.inA++; else seen.set(x[i], { a: i, b: -1, inA: 1, inB: 0 });
    }
    for (let j = b0; j < b1; j++) {
        const s = seen.get(y[j]);
        if (s) { s.inB++; s.b = j; }
    }
    const candidates = [...seen.values()].filter(s => s.inA === 1 && s.inB === 1).sort((p, q) => p.a - q.a);

    // Longest increasing subsequence on the b positions (patience sorting).
    const tops: number[] = [];
    const back = new Int32Array(candidates.length).fill(-1);
    candidates.forEach((c, k) => {
        let lo = 0;
        let hi = tops.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (candidates[tops[mid]].b < c.b) lo = mid + 1; else hi = mid;
        }
        if (lo > 0) back[k] = tops[lo - 1];
        tops[lo] = k;
    });
    const anchors: Pairs = [];
    for (let k = tops.length ? tops[tops.length - 1] : -1; k >= 0; k = back[k]) anchors.push([candidates[k].a, candidates[k].b]);
    return anchors.reverse();
}

/** In order, each element of `y` matched to the first later equal element of `x`: a common subsequence, not always the longest. */
function greedyAlign(x: Int32Array, y: Int32Array, a0: number, a1: number, b0: number, b1: number, out: Pairs): void {
    const positions = new Map<number, number[]>();
    for (let i = a0; i < a1; i++) {
        const list = positions.get(x[i]);
        if (list) list.push(i); else positions.set(x[i], [i]);
    }
    let last = a0 - 1;
    for (let j = b0; j < b1; j++) {
        const list = positions.get(y[j]);
        if (!list) continue;
        let lo = 0;
        let hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (list[mid] <= last) lo = mid + 1; else hi = mid;
        }
        if (lo < list.length) { last = list[lo]; out.push([last, j]); }
    }
}

type Op<T> =
    | { op: 'equal'; a: T; b: T }
    | { op: 'changed'; a: T; b: T }
    | { op: 'removed'; a: T }
    | { op: 'added'; b: T };

/** How many added blocks past the last pairing a removed block is compared with. */
const PAIR_WINDOW = 50;
/** `pairable` calls one `diffSeq` may make; past it, what is left is removed + added. */
const PAIR_BUDGET = 250_000;

/**
 * Aligns two sequences: equal keys first (`lcs`), then, between two equal
 * anchors, each removed element is paired with the first later added element
 * (within `PAIR_WINDOW`) it is `pairable` with, so a revised block reads as one
 * change and not as a deletion plus an insertion. The scan is bounded, so a
 * wholly rewritten document costs linear time; past the bound a revised block
 * reads as removed + added, which is still correct, only coarser.
 */
function diffSeq<T>(a: readonly T[], b: readonly T[], key: (x: T) => string, pairable: (x: T, y: T) => boolean): Array<Op<T>> {
    const anchors = lcs(a.map(key), b.map(key));
    const ops: Array<Op<T>> = [];
    let budget = PAIR_BUDGET;
    let i = 0;
    let j = 0;
    const gap = (toA: number, toB: number): void => {
        let next = j;
        for (; i < toA; i++) {
            let found = -1;
            const limit = Math.min(toB, next + PAIR_WINDOW);
            for (let k = next; k < limit && budget > 0; k++) {
                budget--;
                if (pairable(a[i], b[k])) { found = k; break; }
            }
            if (found >= 0) {
                for (; next < found; next++) ops.push({ op: 'added', b: b[next] });
                ops.push({ op: 'changed', a: a[i], b: b[found] });
                next = found + 1;
            } else {
                ops.push({ op: 'removed', a: a[i] });
            }
        }
        for (; next < toB; next++) ops.push({ op: 'added', b: b[next] });
        j = toB;
    };
    for (const [pa, pb] of anchors) {
        gap(pa, pb);
        ops.push({ op: 'equal', a: a[pa], b: b[pb] });
        i = pa + 1;
        j = pb + 1;
    }
    gap(a.length, b.length);
    return ops;
}

/** The inline atoms of a text, counted. */
interface Bag { counts: Map<string, number>; size: number }

/** Bags by text, for one `redlineBody` call: pairing compares the same block with many others. */
const bagCache = new Map<string, Bag>();

function bagOf(text: string): Bag {
    let bag = bagCache.get(text);
    if (!bag) {
        const counts = new Map<string, number>();
        const { toks } = tokenize(text);
        for (const t of toks) counts.set(t.atom, (counts.get(t.atom) ?? 0) + 1);
        bag = { counts, size: toks.length };
        bagCache.set(text, bag);
    }
    return bag;
}

/** Dice coefficient over the inline atoms (a multiset): 1 for the same words, 0 for none in common. */
function similarity(x: string, y: string): number {
    const bx = bagOf(x);
    const by = bagOf(y);
    if (bx.size + by.size === 0) return 1;
    const [small, large] = bx.counts.size <= by.counts.size ? [bx, by] : [by, bx];
    let common = 0;
    for (const [atom, n] of small.counts) common += Math.min(n, large.counts.get(atom) ?? 0);
    return (2 * common) / (bx.size + by.size);
}

const textOf = (lines: readonly string[]): string => lines.map(l => l.trimEnd()).join('\n');

function nodeKey(node: Node): string {
    if (node.kind === 'frame' && node.type === 'item') return `item\0${node.task.trim()}\0${textOf(node.children.flatMap(childLines))}`;
    return `${node.kind}\0${node.kind === 'leaf' ? node.type : node.kind === 'frame' ? node.type : node.ordered}\0${textOf(node.src)}`;
}

/** A child's lines with its own gap, for keying an item by content rather than by its marker. */
function childLines(node: Node): string[] {
    return [...blanks(node.gap), ...node.src];
}

function leafLabel(node: Leaf): string {
    return /^\s*\*?\[([^\]]+)\]/.exec(node.body[0])?.[1] ?? '';
}

function pairable(x: Node, y: Node): boolean {
    if (x.kind === 'leaf' && y.kind === 'leaf') {
        if (x.type !== y.type) return false;
        switch (x.type) {
            case 'paragraph':
            case 'heading':
                return similarity(textOf(x.body), textOf(y.body)) >= 0.5;
            case 'table':
                return tableColumns(x.body) === tableColumns(y.body) && similarity(textOf(x.body), textOf(y.body)) >= 0.3;
            case 'footnote':
            case 'abbr':
            case 'linkref':
                return leafLabel(x) === leafLabel(y);
            default:
                return true;
        }
    }
    if (x.kind === 'frame' && y.kind === 'frame') {
        if (x.type !== y.type) return false;
        if (x.type === 'item') return similarity(textOf(x.children.flatMap(childLines)), textOf(y.children.flatMap(childLines))) >= 0.5;
        return textOf(x.head) === textOf(y.head) || similarity(textOf(x.src), textOf(y.src)) >= 0.5;
    }
    return x.kind === 'list' && y.kind === 'list' && x.ordered === y.ordered;
}

// ── Inline marks ──────────────────────────────────────────────────────────────

type Mark = 'ins' | 'del';

/** ASCII punctuation, every character of which CommonMark lets a backslash escape. */
const PUNCT_RE = /[!-/:-@[-`{-~]/;
/** Emphasis-like atoms whose delimiters are harmless and whose content is neutralised in turn. */
const EMPHASIS_RE = /^(\*\*|__|~~|==|\+\+|\*|_|\^|~)([\s\S]+)\1$/;
const ATTR_BLOCK_RE = /^\{[^{}\n]*\}$/;
/** A GitHub alert's type marker, which must open its blockquote's first line as written. */
const ALERT_MARKER_RE = /^\[![A-Za-z]+\]$/;

/**
 * `text` as literal text: every ASCII punctuation character backslash-escaped
 * (an escape already there is kept), line breaks as spaces. Nothing in the
 * result can be a tag, a link, an image, a formula, an attribute block, a
 * footnote or a directive, and no raw-Markdown pass downstream can match it.
 * `&` is left alone: an entity only ever renders as a character.
 */
function literalText(text: string): string {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < text.length && PUNCT_RE.test(text[i + 1])) { out += ch + text[i + 1]; i++; continue; }
        if (ch === '\n' || ch === '\r') { out += ' '; continue; }
        out += ch !== '&' && PUNCT_RE.test(ch) ? `\\${ch}` : ch;
    }
    return out;
}

/**
 * A deleted atom, made unable to do anything but show what it was. A whole code
 * span stays a code span (its content is literal already); emphasis keeps its
 * delimiters around neutralised content; everything else (links, images,
 * formulas, HTML tags and comments, autolinks, `{attributes}`, `^[notes]`,
 * words) becomes `literalText`. Line breaks inside an atom become spaces, so a
 * deleted atom is always on one line.
 */
function neutralise(atom: string): string {
    const whole = matchAtom(atom, 0) === atom;
    if (whole && atom.startsWith('`')) return atom.replace(/\r?\n/g, ' ');
    const em = whole ? EMPHASIS_RE.exec(atom) : null;
    if (em) return em[1] + neutraliseText(em[2]) + em[1];
    return literalText(atom);
}

/** `text` made inert (see `neutralise`), on one line: emphasis and code spans stay, the rest is literal. */
export function neutraliseText(text: string): string {
    const { lead, toks } = tokenize(text);
    return lead.replace(/\s+/g, ' ') + toks.map(t => neutralise(t.atom) + t.ws.replace(/\s+/g, ' ')).join('');
}

/**
 * Wraps atoms in `<tag>`, one wrapper per line, so a mark never spans a line
 * break (a line that starts with the mark tag can never start a block). A
 * line breaks only in the whitespace between two atoms, never inside one: an
 * inserted atom keeps its own line breaks inside its wrapper, a deleted one has
 * none left (`neutralise`). Spaces before a break are dropped (in deleted
 * text they would be a hard break of their own). Inserted text keeps blank
 * lines and the indentation after a break (a footnote's continuation);
 * deleted text, which is no longer what it was, keeps neither.
 */
function markToks(tag: Mark, toks: readonly Tok[]): string {
    const lines: Array<{ indent: string; text: string }> = [];
    let line = { indent: '', text: '' };
    toks.forEach((t, k) => {
        line.text += tag === 'del' ? neutralise(t.atom) : t.atom;
        if (k === toks.length - 1) return;
        if (!t.ws.includes('\n')) { line.text += t.ws; return; }
        lines.push(line);
        const breaks = t.ws.split('\n');
        if (tag === 'ins') for (let n = 2; n < breaks.length; n++) lines.push({ indent: '', text: '' });
        line = { indent: tag === 'ins' ? breaks[breaks.length - 1] : '', text: '' };
    });
    lines.push(line);
    return lines.map(({ indent, text }) => {
        if (text === '') return '';
        // An odd run of trailing backslashes would escape the `<` of the closing tag.
        const safe = /(?:^|[^\\])(?:\\\\)*\\$/.test(text) ? `${text}\\` : text;
        return `${indent}<${tag}>${safe}</${tag}>`;
    }).join('\n');
}

/**
 * Marks every atom of `lines` as inserted or deleted, keeping the line
 * structure. An inserted block's closing `{attributes}` stays outside the mark,
 * where markdown-it-attrs still finds it.
 */
function markLines(lines: readonly string[], mark: Mark): string[] {
    const { lead, toks } = tokenize(lines.join('\n'));
    if (toks.length === 0) return [...lines];
    let attrs = '';
    let marked = toks;
    let alert = '';
    // An inserted alert's `[!NOTE]` stays first and unmarked, or it is no alert.
    if (mark === 'ins' && ALERT_MARKER_RE.test(toks[0].atom)) {
        alert = toks[0].atom + (toks.length > 1 ? toks[0].ws : '');
        marked = toks.slice(1);
    }
    if (mark === 'ins' && marked.length > 1 && ATTR_BLOCK_RE.test(marked[marked.length - 1].atom)) {
        const before = marked[marked.length - 2].ws;
        attrs = (before.includes('\n') ? '\n' : before) + marked[marked.length - 1].atom;
        marked = marked.slice(0, -1);
    }
    const body = marked.length ? markToks(mark, marked) : '';
    return (lead.replace(/[^\n]/g, '') + alert + body + attrs).split('\n');
}

/**
 * Word diff of two runs of inline Markdown. Equal atoms keep the new text's own
 * spacing and line breaks; each changed stretch becomes `<del>old</del>
 * <ins>new</ins>`.
 */
function wordDiff(oldText: string, newText: string): { lines: string[]; changed: boolean } {
    const a = tokenize(oldText);
    const b = tokenize(newText);
    let out = b.lead;
    let changed = false;
    // A new alert marker stays first and unmarked, or it is no alert; the old
    // one, if any, is struck at the start of the body after it.
    if (b.toks.length && ALERT_MARKER_RE.test(b.toks[0].atom) && a.toks[0]?.atom !== b.toks[0].atom) {
        // Anything after it on its line would be the alert's title: a lone
        // marker gets a line of its own before the struck old text.
        out += b.toks[0].atom + (b.toks.length > 1 ? b.toks[0].ws : '\n');
        b.toks = b.toks.slice(1);
        changed = true;
    }
    const pairs = lcs(a.toks.map(t => t.atom), b.toks.map(t => t.atom));
    let i = 0;
    let j = 0;
    const stretch = (toA: number, toB: number): void => {
        const dels = a.toks.slice(i, toA);
        const inss = b.toks.slice(j, toB);
        if (!dels.length && !inss.length) return;
        changed = true;
        if (inss.length) {
            if (dels.length) out += `${markToks('del', dels)} `;
            out += markToks('ins', inss) + inss[inss.length - 1].ws;
            return;
        }
        // Deleted only: the struck words stand where they stood, spaced as they
        // were from the words around them (`*foo* <del>and *bar*</del>, yes`).
        if (i > 0 && a.toks[i - 1].ws !== '' && out !== '' && !/\s$/.test(out)) out += ' ';
        out += markToks('del', dels);
        if (dels[dels.length - 1].ws !== '') out += ' ';
    };
    for (const [pa, pb] of pairs) {
        stretch(pa, pb);
        out += b.toks[pb].atom + b.toks[pb].ws;
        i = pa + 1;
        j = pb + 1;
    }
    stretch(a.toks.length, b.toks.length);
    return { lines: out.replace(/[ \t]+$/, '').split('\n'), changed };
}

// ── Tables ────────────────────────────────────────────────────────────────────

/** Splits a pipe-table row into its cells, honouring `\|` and a `|` inside a review mark. */
export function tableCells(row: string): string[] {
    let text = row.trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (/(?:^|[^\\])\|$/.test(text)) text = text.slice(0, -1);
    const cells: string[] = [];
    let cell = '';
    for (let k = 0; k < text.length; k++) {
        if (text[k] === '\\' && k + 1 < text.length) { cell += text[k] + text[k + 1]; k++; continue; }
        if (text[k] === '{') {
            REVIEW_MARK_RE.lastIndex = k;
            const mark = REVIEW_MARK_RE.exec(text)?.[0];
            if (mark) { cell += mark; k += mark.length - 1; continue; }
        }
        if (text[k] === '|') { cells.push(cell.trim()); cell = ''; continue; }
        cell += text[k];
    }
    cells.push(cell.trim());
    return cells;
}

function tableColumns(body: readonly string[]): number {
    return body.length > 1 ? tableCells(body[1]).length : 0;
}

const tableRow = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

function markRow(row: string, mark: Mark): string {
    return tableRow(tableCells(row).map(c => c === '' ? c : markLines([c], mark).join(' ')));
}

function markTable(body: readonly string[], mark: Mark): string[] {
    return body.map((row, k) => k === 1 ? row : markRow(row, mark));
}

/** Row-by-row table diff; null when the column count changed and the tables are not comparable. */
function diffTable(a: readonly string[], b: readonly string[]): { lines: string[]; changed: boolean } | null {
    if (tableColumns(a) !== tableColumns(b)) return null;
    let changed = false;
    const rowDiff = (x: string, y: string): string => {
        const cx = tableCells(x);
        const cy = tableCells(y);
        const cells = cy.map((cell, k) => {
            const d = wordDiff(cx[k] ?? '', cell);
            if (d.changed) changed = true;
            return d.lines.join(' ');
        });
        return tableRow(cells);
    };
    const lines = [textOf([a[0]]) === textOf([b[0]]) ? b[0] : rowDiff(a[0], b[0]), b[1]];
    // An alignment change cannot carry a mark of its own, but it is a change.
    const alignment = (row: string) => tableCells(row).map(c => `${c.startsWith(':') ? 'l' : ''}${c.endsWith(':') ? 'r' : ''}`).join('|');
    if (alignment(a[1]) !== alignment(b[1])) changed = true;
    const rowKey = (r: string) => tableCells(r).join('\0');
    for (const op of diffSeq(a.slice(2), b.slice(2), rowKey,
        (x, y) => tableCells(x).length === tableCells(y).length
            && similarity(tableCells(x).join(' '), tableCells(y).join(' ')) >= 0.3)) {
        if (op.op === 'equal') lines.push(op.b);
        else if (op.op === 'changed') lines.push(rowDiff(op.a, op.b));
        else if (op.op === 'added') { lines.push(markRow(op.b, 'ins')); changed = true; }
        else { lines.push(markRow(op.a, 'del')); changed = true; }
    }
    return { lines, changed };
}

// ── Rendering ─────────────────────────────────────────────────────────────────

/**
 * The line an unclosed fence, `$$` formula, comment, raw-HTML block or `:::`
 * container needs to end where it ended in its own document, or null when it
 * is closed. Such a block runs to the end of its parent; in a redline more
 * follows it there (wrappers, removed blocks), which it would swallow whole.
 */
function missingCloser(node: Node): string | null {
    if (node.kind === 'frame') {
        return node.type === 'container' && !node.tail.length ? CONTAINER_RE.exec(node.head[0])![1] : null;
    }
    if (node.kind !== 'leaf') return null;
    const body = node.body;
    const text = body.join('\n');
    switch (node.type) {
        case 'fence': {
            const open = FENCE_RE.exec(body[0])!;
            const close = body.length > 1 ? /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(body[body.length - 1]) : null;
            return close && close[1][0] === open[1][0] && close[1].length >= open[1].length ? null : open[1];
        }
        case 'math':
            if (body.length === 1) return body[0].trim().slice(2).includes('$$') ? null : '$$';
            return body[body.length - 1].includes('$$') ? null : '$$';
        case 'comment':
        case 'html': {
            const comment = /^ {0,3}<!--/.exec(body[0]);
            if (comment) return text.includes('-->', comment[0].length) ? null : '-->';
            const raw = /^ {0,3}<(script|pre|style|textarea)\b/i.exec(body[0]);
            return raw && !new RegExp(`</${raw[1]}>`, 'i').test(text) ? `</${raw[1]}>` : null;
        }
        default:
            return null;
    }
}

/** A block's lines as written, closed if it ran to the end of its parent (`missingCloser`). */
function asWritten(node: Node): string[] {
    const closer = missingCloser(node);
    return closer === null ? [...node.src] : [...node.src, closer];
}

/** A leaf's own lines (no caption) as written, closed like `asWritten`. */
function bodyAsWritten(node: Leaf): string[] {
    const closer = missingCloser(node);
    return closer === null ? [...node.body] : [...node.body, closer];
}

function wrap(cls: string, lines: readonly string[]): string[] {
    return lines.length ? [`<div class="${cls}">`, '', ...lines, '', '</div>'] : [];
}

/** Splits an ATX heading into its hashes, its text, and any trailing `{attrs}` / `<!-- … -->` it carries. */
function splitHeading(line: string): { hashes: string; text: string; trailing: string } {
    const m = ATX_RE.exec(line)!;
    const content = m[2].replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '');
    const t = /^(.*?)(\s*(?:(?:\{[^}]*\}|<!--[^>]*-->)\s*)*)$/.exec(content)!;
    return { hashes: m[1], text: t[1], trailing: t[2] };
}

/** A heading's text lines, without the `#`s, a setext underline or trailing attributes. */
function headingText(body: readonly string[]): string[] {
    return ATX_RE.test(body[0]) ? [splitHeading(body[0]).text] : body.slice(0, -1);
}

/** A fenced block that shows `lines` verbatim and can never be anything else. */
/**
 * A line the pipeline would act on before Markdown is parsed, wherever it
 * stands: `[!include](…)`, `[!approvals]` or any later `[!…]` directive, and an
 * abbreviation definition `*[…]:`. Since 1.8.1 the include and approvals
 * passes ask the parser where a fence is, so they do skip one nested in a
 * frame. The joiner stays: it does not depend on what any pass, present or
 * later, takes for a fence, and the redline puts a deleted block inside the
 * frame it was in.
 */
const RAW_DIRECTIVE_RE = /^[ \t]*(?:\[(?=!)|\*(?=\[))/;

/** U+2060 WORD JOINER: zero width and never a line break, so the line reads as written. */
const WORD_JOINER = '\u2060';

/**
 * Deleted content as a plain code block with no language, so nothing renders
 * it. Each line a raw pass would act on gets a word joiner after its first
 * bracket or star: the reader sees the same characters, and no pattern of the
 * pipeline matches the line at any indentation. The fence is not relied on.
 */
function inertCodeBlock(lines: readonly string[]): string[] {
    const longest = Math.max(0, ...lines.flatMap(l => [...l.matchAll(/`+/g)].map(m => m[0].length)));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return [fence, ...lines.map(l => l.replace(RAW_DIRECTIVE_RE, (m: string) => m + WORD_JOINER)), fence];
}

function markCaption(caption: Leaf, mark: Mark): string[] {
    if (mark === 'del') return markLines(caption.body, 'del');
    // The `Table:` / `Figure:` prefix stays outside the mark, or applyCaptions would not number it.
    const m = /^((?:Table|Figure):\s*)([\s\S]*)$/.exec(caption.body.join('\n'))!;
    return (m[1] + markLines(m[2].split('\n'), 'ins').join('\n')).split('\n');
}

/**
 * What a deleted fence, formula, indented code block or rule showed, for a
 * plain code block: a fence's content without its fence lines, an indented
 * block without its indentation, anything else as written.
 */
function deletedSource(node: Leaf): string[] {
    if (node.type === 'code') return node.body.map(l => deindent(l, 4));
    if (node.type !== 'fence') return [...node.body];
    const open = FENCE_RE.exec(node.body[0])!;
    const last = node.body.length - 1;
    const close = last > 0 ? /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(node.body[last]) : null;
    const closed = !!close && close[1][0] === open[1][0] && close[1].length >= open[1].length;
    const indent = node.body[0].length - node.body[0].trimStart().length;
    return node.body.slice(1, closed ? last : undefined).map(l => deindent(l, indent));
}

/** A leaf's own lines marked as wholly inserted or deleted (deleted ones made inert). */
function markLeafBody(node: Leaf, mark: Mark): string[] {
    switch (node.type) {
        case 'paragraph':
            return markLines(node.body, mark);
        case 'figure':
            // An inserted figure stays a bare image paragraph, or applyCaptions
            // would not number its caption; the wrapper's bar marks it.
            return mark === 'ins' ? [...node.body] : markLines(node.body, 'del');
        case 'fence':
        case 'math':
        case 'code':
        case 'hr':
            // Deleted: a plain code block of what it showed, with no language, so
            // nothing renders it (a diagram, a formula) and no raw-Markdown pass
            // (includes, the glossary) reads inside it.
            return mark === 'ins' ? bodyAsWritten(node) : inertCodeBlock(deletedSource(node));
        case 'heading': {
            if (mark === 'del') return markLines(headingText(node.body), 'del');
            if (!ATX_RE.test(node.body[0])) return [...markLines(node.body.slice(0, -1), 'ins'), node.body[node.body.length - 1]];
            const h = splitHeading(node.body[0]);
            return h.text ? [`${h.hashes} ${markLines([h.text], 'ins')[0]}${h.trailing}`] : [...node.body];
        }
        case 'table':
            return markTable(node.body, mark);
        case 'html':
            return mark === 'ins' ? bodyAsWritten(node) : inertCodeBlock(node.body);
        case 'review':
            return mark === 'ins' ? [...node.body] : inertCodeBlock(node.body);
        case 'directive':
        case 'abbr':
            return mark === 'ins' ? [...node.body] : markLines(node.body, 'del');
        case 'footnote': {
            if (mark === 'del') return markLines(node.body, 'del');
            const m = /^( {0,3}\[\^[^\]]+\]:[ \t]*)([\s\S]*)$/.exec(node.body.join('\n'))!;
            return m[2] ? (m[1] + markLines(m[2].split('\n'), 'ins').join('\n')).split('\n') : [...node.body];
        }
        case 'comment':
        case 'linkref':
            return mark === 'ins' ? bodyAsWritten(node) : [];
    }
}

/** Frames whose head can act (an id, a class, a page break, a title, a container's renderer). */
const ACTING_FRAMES = new Set<FrameType>(['container', 'admonition', 'htmlblock']);

/** Whether a deleted node renders as a different kind of block than it was (a heading as a paragraph). */
function changesKind(node: Node, mark: Mark): boolean {
    if (mark !== 'del') return false;
    if (node.kind === 'frame') return ACTING_FRAMES.has(node.type);
    return node.kind === 'leaf' && !['paragraph', 'table', 'comment', 'linkref'].includes(node.type);
}

/** A whole node marked as inserted or deleted, in its parent's coordinates. */
function markNode(node: Node, mark: Mark): string[] {
    if (node.kind === 'leaf') {
        const lines = markLeafBody(node, mark);
        if (node.caption) lines.push(...blanks(Math.max(1, node.caption.gap)), ...markCaption(node.caption, mark));
        return lines;
    }
    if (node.kind === 'list') {
        return node.items.flatMap((item, k) => [...blanks(k ? item.gap : 0), ...markItem(item, mark, null)]);
    }
    const inner = markSeq(node.children, mark);
    if (mark === 'del' && ACTING_FRAMES.has(node.type)) {
        // A deleted frame acts through nothing: its head (`::: landscape`,
        // `!!! note "<img …>"`, `<div id=… style=…>`) is shown as struck text,
        // its closing line is dropped, and its children follow, deleted in turn.
        const head = markLines(node.head, 'del');
        return inner.length ? [...head, '', ...inner] : head;
    }
    return frameLines(node, inner, node.tailGap);
}

function markSeq(nodes: readonly Node[], mark: Mark): string[] {
    const lines: string[] = [];
    nodes.forEach((node, k) => {
        const own = markNode(node, mark);
        if (!own.length) return;
        const forced = k > 0 && (changesKind(node, mark) || changesKind(nodes[k - 1], mark));
        lines.push(...blanks(lines.length ? Math.max(node.gap, forced ? 1 : 0) : node.gap), ...own);
    });
    return lines;
}

/** Puts a frame's (re-rendered) children back inside its opening, prefix and closing lines. */
function frameLines(node: Frame, inner: readonly string[], tailGap: number): string[] {
    switch (node.type) {
        case 'admonition':
            return [...node.head, ...inner.map(l => l === '' ? '' : `    ${l}`)];
        case 'blockquote':
            return inner.map(l => l === '' ? '>' : `> ${l}`);
        case 'item': {
            const first = `${node.marker}${node.task}`;
            if (!inner.length) return [first.trimEnd()];
            return inner.map((l, k) => k === 0 ? (l === '' ? first.trimEnd() : first + l) : l === '' ? '' : node.pad + l);
        }
        default: {
            // A wrapper's closing `</div>` is an HTML block that runs to the next
            // blank line, and would swallow the closing fence without one.
            const gap = inner.length && /<\/div>\s*$/.test(inner[inner.length - 1]) ? Math.max(tailGap, 1) : tailGap;
            const closer = missingCloser(node);
            const tail = closer === null ? node.tail : [closer];
            return [...node.head, ...inner, ...blanks(tail.length ? gap : 0), ...tail];
        }
    }
}

/**
 * Adds `cls` through markdown-it-attrs at the end of an item's first
 * paragraph, which puts the class on the `<li>` itself. A line that already
 * ends in an attribute block of its own (`{.mine}`) gets the class added to
 * that block, so the item keeps both.
 */
function withItemClass(line: string, cls: string): string {
    if (!/(?:^|[^\\])\{[^{}\n]*\}[ \t]*$/.test(line)) return `${line} {.${cls}}`;
    const close = line.lastIndexOf('}');
    return `${line.slice(0, close)} .${cls}${line.slice(close)}`;
}

/** Item lines whose first paragraph (`firstLen` lines of `inner`) carries `cls` on the `<li>`. */
function classedItem(item: Frame, inner: string[], firstLen: number, cls: string): string[] {
    if (firstLen === 0) return frameLines(item, wrap(cls, inner), 0);
    const tagged = withItemClass(inner[firstLen - 1], cls);
    return frameLines(item, [...inner.slice(0, firstLen - 1), tagged, ...inner.slice(firstLen)], 0);
}

/** A wholly added or removed item; `marker` restyles a removed item's bullet to match the list it now sits in. */
function markItem(item: Frame, mark: Mark, cls: string | null, marker?: string): string[] {
    const styled = marker ? { ...item, marker } : item;
    const inner = markSeq(item.children, mark);
    if (!cls) return frameLines(styled, inner, 0);
    const first = item.children[0];
    const firstLen = first?.kind === 'leaf' && first.type === 'paragraph' && first.gap === 0 ? markNode(first, mark).length : 0;
    return classedItem(styled, inner, firstLen, cls);
}

/** Renders one diffed sequence of siblings, counting what it marks. */
function renderSeq(ops: ReadonlyArray<Op<Node>>, stats: RedlineStats, item?: { task: boolean }): { lines: string[]; firstLen: number; cls: string | null } {
    const lines: string[] = [];
    let firstLen = 0;
    let cls: string | null = null;
    let prevPlain = true;
    const taskChanged = item?.task ?? false;

    ops.forEach((op, k) => {
        const node = op.op === 'removed' ? op.a : op.b;
        let own: string[];
        let plain = op.op === 'equal';

        // An item's first paragraph is marked through the <li>'s class, not a wrapper.
        const firstPara = item && k === 0 && node.kind === 'leaf' && node.type === 'paragraph';
        if (firstPara && op.op === 'changed' && op.a.kind === 'leaf') {
            const d = wordDiff(op.a.body.join('\n'), (op.b as Leaf).body.join('\n'));
            own = d.changed ? d.lines : [...op.b.src];
            plain = true;
            if (d.changed || taskChanged) { stats.changed++; cls = 'rev-changed'; firstLen = own.length; }
        } else if (firstPara && (op.op === 'added' || op.op === 'removed')) {
            own = markNode(node, op.op === 'added' ? 'ins' : 'del');
            stats[op.op]++;
            cls = op.op === 'added' ? 'rev-added' : 'rev-removed';
            firstLen = own.length;
            plain = true;
        } else if (firstPara && op.op === 'equal' && taskChanged) {
            own = [...op.b.src];
            stats.changed++;
            cls = 'rev-changed';
            firstLen = own.length;
        } else {
            const r = renderOp(op, stats);
            own = r.lines;
            plain = r.plain;
        }
        if (!own.length) return;

        let gap = node.gap;
        // Anything but the block as written gets a blank line on both sides: a
        // wrapper's `</div>` runs to the next blank line, and a struck paragraph
        // next to a kept one would merge into it.
        if (lines.length && (!plain || !prevPlain)) gap = Math.max(gap, 1);
        lines.push(...blanks(gap), ...own);
        prevPlain = plain;
    });
    return { lines, firstLen, cls };
}

/** One op's lines; `plain` when they are the block as written, with no wrapper. */
function renderOp(op: Op<Node>, stats: RedlineStats): { lines: string[]; plain: boolean } {
    switch (op.op) {
        case 'equal':
            return { lines: asWritten(op.b), plain: true };
        case 'added': {
            const node = op.b;
            if (node.kind === 'leaf' && INVISIBLE.has(node.type)) return { lines: asWritten(node), plain: true };
            stats.added++;
            // A definition renders nowhere in the flow, so a wrapper would be an empty bar.
            if (node.kind === 'leaf' && (node.type === 'footnote' || node.type === 'abbr')) return { lines: markNode(node, 'ins'), plain: true };
            return { lines: wrap('rev-added', markNode(node, 'ins')), plain: false };
        }
        case 'removed': {
            const node = op.a;
            if (node.kind === 'leaf' && INVISIBLE.has(node.type)) return { lines: [], plain: true };
            stats.removed++;
            return { lines: wrap('rev-removed', markNode(node, 'del')), plain: false };
        }
        case 'changed':
            // The pairing can meet a block's identical twin (one the alignment
            // could not place, say two blocks that swapped): that is no change.
            if (nodeKey(op.a) === nodeKey(op.b)) return { lines: asWritten(op.b), plain: true };
            return renderChanged(op.a, op.b, stats);
    }
}

function captionDiff(a: Leaf, b: Leaf): { lines: string[]; changed: boolean } {
    if (a.caption && b.caption) return wordDiff(a.caption.body.join('\n'), b.caption.body.join('\n'));
    if (b.caption) return { lines: markCaption(b.caption, 'ins'), changed: true };
    if (a.caption) return { lines: markCaption(a.caption, 'del'), changed: true };
    return { lines: [], changed: false };
}

function withCaption(lines: string[], caption: string[], gap: number): string[] {
    return caption.length ? [...lines, ...blanks(Math.max(1, gap)), ...caption] : lines;
}

function renderChanged(a: Node, b: Node, stats: RedlineStats): { lines: string[]; plain: boolean } {
    if (a.kind === 'leaf' && b.kind === 'leaf') return renderChangedLeaf(a, b, stats);
    // A changed list marks its items, never itself, so it needs no blank line
    // around it, and one would turn a tight parent item loose.
    if (a.kind === 'list' && b.kind === 'list') return { lines: renderList(a, b, stats), plain: true };
    if (a.kind === 'frame' && b.kind === 'frame') {
        let ops = diffSeq(a.children, b.children, nodeKey, pairable);
        if (b.type === 'blockquote' && opensWithAlert(b.children[0])) ops = alertFirst(ops);
        const inner = renderSeq(ops, stats).lines;
        const lines = frameLines(b, inner, b.tailGap);
        if (textOf(a.head) === textOf(b.head)) return { lines, plain: false };
        stats.changed++;
        return { lines: wrap('rev-changed', lines), plain: false };
    }
    // Pairing never matches different kinds; this keeps the function total.
    stats.removed++;
    stats.added++;
    return { lines: [...wrap('rev-removed', markNode(a, 'del')), '', ...wrap('rev-added', markNode(b, 'ins'))], plain: false };
}

/** Whether `node` is a paragraph that opens with a GitHub alert marker (`[!NOTE]`). */
function opensWithAlert(node: Node | undefined): boolean {
    return node?.kind === 'leaf' && node.type === 'paragraph' && ALERT_MARKER_RE.test(tokenize(node.body[0]).toks[0]?.atom ?? '');
}

/**
 * Puts the new alert paragraph before any removed blocks ahead of it: the alert
 * plugin reads the quote's first paragraph, which a struck one would otherwise be.
 */
function alertFirst<T>(ops: ReadonlyArray<Op<T>>): Array<Op<T>> {
    const k = ops.findIndex(op => op.op !== 'removed');
    return k > 0 ? [ops[k], ...ops.slice(0, k), ...ops.slice(k + 1)] : [...ops];
}

function renderChangedLeaf(a: Leaf, b: Leaf, stats: RedlineStats): { lines: string[]; plain: boolean } {
    const gap = b.caption?.gap ?? a.caption?.gap ?? 1;
    switch (b.type) {
        case 'paragraph': {
            const d = wordDiff(a.body.join('\n'), b.body.join('\n'));
            if (!d.changed) return { lines: [...b.src], plain: true };
            stats.changed++;
            return { lines: wrap('rev-changed', d.lines), plain: false };
        }
        case 'heading':
            // Never a word diff: deleted words inside a heading would reach its id,
            // the TOC and the running header. The old text is shown struck outside it.
            stats.changed++;
            return { lines: wrap('rev-changed', [...markLeafBody(a, 'del'), '', ...markLeafBody(b, 'ins')]), plain: false };
        case 'table': {
            const t = diffTable(a.body, b.body);
            const c = captionDiff(a, b);
            if (t && !t.changed && !c.changed) return { lines: [...b.src], plain: true };
            stats.changed++;
            const table = t ? t.lines : [...markTable(a.body, 'del'), '', ...markTable(b.body, 'ins')];
            return { lines: wrap('rev-changed', withCaption(table, c.lines, gap)), plain: false };
        }
        case 'footnote': {
            const head = /^( {0,3}\[\^[^\]]+\]:[ \t]*)/;
            const d = wordDiff(a.body.join('\n').replace(head, ''), b.body.join('\n').replace(head, ''));
            if (!d.changed) return { lines: [...b.src], plain: true };
            stats.changed++;
            const label = head.exec(b.body[0])![1];
            return { lines: [label + d.lines[0], ...d.lines.slice(1)], plain: true };
        }
        case 'abbr':
            stats.changed++;
            return { lines: [...b.src], plain: true };
        case 'comment':
        case 'linkref':
            return { lines: asWritten(b), plain: true };
        default: {
            // Compared whole: the old block as removed, the new one as added. The
            // new caption sits with the new block, where applyCaptions finds it.
            stats.changed++;
            const c = captionDiff(a, b);
            const removed = withCaption(markLeafBody(a, 'del'), a.caption && !b.caption ? c.lines : [], gap);
            const added   = withCaption(markLeafBody(b, 'ins'), b.caption ? c.lines : [], gap);
            return { lines: [...wrap('rev-removed', removed), '', ...wrap('rev-added', added)], plain: false };
        }
    }
}

/** The marker of a removed item, restyled to the bullet or delimiter of the list it is shown in. */
function restyledMarker(marker: string, list: List): string {
    const style = list.items[0] ? (listItemStart(list.items[0].marker)?.style ?? '') : '';
    if (!style) return marker;
    return list.ordered ? marker.replace(/(\d)[.)]/, (_m, d: string) => d + style) : marker.replace(/[-+*]/, literal(style));
}

function renderList(a: List, b: List, stats: RedlineStats): string[] {
    const lines: string[] = [];
    for (const op of diffSeq<Frame>(a.items, b.items, nodeKey, pairable)) {
        const item = op.op === 'removed' ? op.a : op.b;
        let own: string[];
        if (op.op === 'equal') own = [...op.b.src];
        else if (op.op === 'added') { stats.added++; own = markItem(op.b, 'ins', 'rev-added'); }
        else if (op.op === 'removed') { stats.removed++; own = markItem(op.a, 'del', 'rev-removed', restyledMarker(op.a.marker, b)); }
        else if (nodeKey(op.a) === nodeKey(op.b)) own = [...op.b.src];
        else own = renderChangedItem(op.a, op.b, stats);
        lines.push(...blanks(lines.length ? item.gap : 0), ...own);
    }
    return lines;
}

function renderChangedItem(a: Frame, b: Frame, stats: RedlineStats): string[] {
    const taskChanged = a.task.trim() !== b.task.trim();
    const r = renderSeq(diffSeq(a.children, b.children, nodeKey, pairable), stats, { task: taskChanged });
    if (r.cls) return classedItem(b, r.lines, r.firstLen, r.cls);
    if (taskChanged) { stats.changed++; return frameLines(b, wrap('rev-changed', r.lines), 0); }
    return frameLines(b, r.lines, 0);
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Whether `text` is one paragraph (or one image) and nothing else, so an inline mark can hold it. */
export function isOneParagraph(text: string): boolean {
    const lines = text.split(/\r?\n/);
    try {
        const { nodes } = parseBlocks(lines, 0, lines.length);
        // A figure with its caption is one node here and two paragraphs on the page.
        return nodes.length === 1 && nodes[0].kind === 'leaf' && !nodes[0].caption
            && (nodes[0].type === 'paragraph' || nodes[0].type === 'figure');
    } catch (err) {
        if (!(err instanceof TooDeep)) throw err;
        return false;
    }
}

/**
 * `text` marked as a whole as inserted or deleted, block by block, inside one
 * `<div class="…">`: what a redline draws for added and removed blocks, for the
 * review marks that hold whole blocks. Deleted blocks are inert, by the same
 * code and the same rules as a redline's.
 */
export function markBlocks(text: string, mark: 'ins' | 'del', cls: string): string {
    const lines = text.split(/\r?\n/);
    try {
        assertShallow(lines);
        return wrap(cls, markSeq(parseBlocks(lines, 0, lines.length).nodes, mark)).join('\n');
    } catch (err) {
        if (!(err instanceof TooDeep)) throw err;
        return wrap(cls, mark === 'del' ? inertCodeBlock(lines) : lines).join('\n');
    }
}

/**
 * Compares two Markdown BODIES (frontmatter already stripped, includes NOT yet
 * resolved) and returns the new body carrying revision marks.
 *
 * Line endings follow the new body. An unchanged body comes back byte-identical.
 */
export function redlineBody(oldBody: string, newBody: string): RedlineResult {
    const stats: RedlineStats = { added: 0, removed: 0, changed: 0 };
    if (oldBody === newBody) return { body: newBody, stats };

    const eol = newBody.includes('\r\n') ? '\r\n' : '\n';
    const oldLines = oldBody.split(/\r?\n/);
    const newLines = newBody.split(/\r?\n/);
    try {
        assertShallow(oldLines);
        assertShallow(newLines);
        const before = parseBlocks(oldLines, 0, oldLines.length);
        const after  = parseBlocks(newLines, 0, newLines.length);
        const { lines } = renderSeq(diffSeq(before.nodes, after.nodes, nodeKey, pairable), stats);
        lines.push(...blanks(after.trailingGap));
        return { body: lines.join(eol), stats };
    } catch (err) {
        // Nesting past MAX_PARSE_DEPTH (or a stack that runs out anyway): the
        // comparison falls back to the coarsest correct answer, the old body
        // removed (as inert text) and the new one added as written.
        if (!(err instanceof TooDeep) && !(err instanceof RangeError)) throw err;
        const lines = [...wrap('rev-removed', inertCodeBlock(oldLines)), '', ...wrap('rev-added', newLines), ''];
        return { body: lines.join(eol), stats: { added: 1, removed: 1, changed: 0 } };
    } finally {
        bagCache.clear();
    }
}

/**
 * An HTML block (legend + counts + what it was compared with) to put at the top
 * of the body. It carries no heading, so it reaches neither the TOC nor the
 * heading numbering. Ends with a blank line, so Markdown after it is parsed.
 */
export function buildRedlineLegend(stats: RedlineStats, comparedWith: string, labels: RedlineLabels): string {
    return [
        '<div class="redline-legend">',
        `<p class="redline-legend-heading"><strong>${escHtml(labels.heading)}</strong></p>`,
        '<p class="redline-legend-counts">'
            + `<span class="redline-legend-item redline-legend-added"><ins>${escHtml(labels.added)}</ins>: ${stats.added}</span> `
            + `<span class="redline-legend-item redline-legend-removed"><del>${escHtml(labels.removed)}</del>: ${stats.removed}</span> `
            + `<span class="redline-legend-item redline-legend-changed">${escHtml(labels.changed)}: ${stats.changed}</span>`
            + '</p>',
        `<p class="redline-legend-compared">${escHtml(labels.comparedWith)}: <code>${escHtml(comparedWith)}</code></p>`,
        '</div>',
        '',
    ].join('\n');
}

/**
 * The change bars and the legend, as a `<style>` block.
 *
 * A bar is a left border pulled into the margin by a matching negative margin,
 * so the text inside a wrapper stays where it was. Borders print in WeasyPrint
 * with no colour-adjust setting, and `box-decoration-break: clone` repeats the
 * bar on every page a long block runs onto. A list item takes its class on the
 * `<li>`, where a negative margin would move the bullet, so its bar sits
 * between the bullet and the text instead.
 *
 * The dark-mode block only lightens the bar colours; like the rest of the HTML
 * export's dark mode (css.ts), it applies on screen and never to the PDF.
 */
export const REDLINE_CSS = `<style>
/* ── Redline: change bars ──────────────────────────────── */
.rev-added,
.rev-removed,
.rev-changed {
    border-left: 3px solid #2e7d32;
    padding-left: 0.7em;
    margin-left: calc(-0.7em - 3px);
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
}
li.rev-added,
li.rev-removed,
li.rev-changed {
    padding-left: 0.4em;
    margin-left: 0;
}
.rev-removed { border-left-color: #c62828; }
.rev-changed { border-left-color: #d4a017; }
/* Blocks that cannot carry an inline mark: code, math, images, diagrams. */
.rev-removed pre,
.rev-removed img,
.rev-removed .katex-display { opacity: 0.55; }
.rev-removed pre code { text-decoration: line-through; text-decoration-color: rgba(198, 40, 40, 0.7); }
.rev-added pre { box-shadow: inset 3px 0 0 rgba(46, 125, 50, 0.35); }
/* ── Redline: legend ───────────────────────────────────── */
.redline-legend {
    border: 1px solid #d0d7de;
    border-radius: 4px;
    padding: 0.5em 0.9em;
    margin: 0 0 1.5em;
    font-size: 0.9em;
    break-inside: avoid;
    page-break-inside: avoid;
}
.redline-legend p { margin: 0.2em 0; }
.redline-legend-item { margin-right: 1.2em; white-space: nowrap; }
.redline-legend-item::before {
    content: "";
    display: inline-block;
    width: 3px;
    height: 1em;
    margin-right: 0.4em;
    vertical-align: -0.15em;
    background: #2e7d32;
}
.redline-legend-removed::before { background: #c62828; }
.redline-legend-changed::before { background: #d4a017; }
@media (prefers-color-scheme: dark) {
  .rev-added   { border-left-color: #56d364; }
  .rev-removed { border-left-color: #ff7b72; }
  .rev-changed { border-left-color: #e3b341; }
  .redline-legend { border-color: #4a4a4a; }
  .redline-legend-added::before   { background: #56d364; }
  .redline-legend-removed::before { background: #ff7b72; }
  .redline-legend-changed::before { background: #e3b341; }
}
</style>`;

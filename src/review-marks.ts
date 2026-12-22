import type MarkdownIt from 'markdown-it';
import { log } from './logger';
import { setAttr } from './attributes';
import { escHtml, isReleasedStatus } from './frontmatter';
import { documentLabels } from './labels';
import { REDLINE_CSS, inlineMath, isOneParagraph, markBlocks, neutraliseText, tableCells } from './redline';
import { hasRedline } from './redline-run';
import { REVIEW_DELIMITERS, mayHaveReviewMarks, type ReviewMarkKind } from './review-syntax';

// ── Review marks (CriticMarkup) ───────────────────────────────────────────────
//
//   {>> comment <<}   {== highlighted ==}   {++ added ++}   {-- removed --}
//   {~~ old ~> new ~~}
//
// Two steps, because the pipeline reads a document twice: as raw Markdown
// (includes, variables, the TOC cleanup, the glossary, the split of a table row
// into cells) and then through markdown-it.
//
// 1. `lowerReviewMarks` runs on the raw body before every other pass. It finds
//    the marks and replaces each with placeholders. A comment, and the text of a
//    deletion, travel inside the placeholder, encoded: no pass between here and
//    the renderer can see an `[!include]`, a `|`, a `{{variable}}` or a tag in
//    them. Added and highlighted text is the document's own text, so it stays in
//    the open between an opening and a closing placeholder.
// 2. `registerReviewMarks` adds the inline rule that turns a placeholder into
//    its element, and a core rule for the places where a note may not stand: a
//    heading (it would reach the id, the TOC, the PDF outline and the running
//    header), a caption, and the paragraph of a figure.
//
// Nothing else in the document changes: a body with no opener in it is returned
// as it came, and no placeholder ever leaves this module (`restoreReviewMarks`).

type Token       = ReturnType<MarkdownIt.MarkdownIt['parse']>[number];
type StateInline = Parameters<Parameters<MarkdownIt.MarkdownIt['inline']['ruler']['push']>[1]>[0];
type StateCore   = Parameters<Parameters<MarkdownIt.MarkdownIt['core']['ruler']['push']>[1]>[0];

/** How many marks a document holds, its included documents counted in. */
export interface ReviewTally { marks: number }

// ── Placeholders ──────────────────────────────────────────────────────────────
//
// `<`, U+FDD0, a kind, the payload in hex, U+FDD1, `>`. The angle brackets are
// there for markdown-it: its text rule stops at one, so the inline rule gets a
// look, a bare URL ends at one, and emphasis treats it as the punctuation the
// braces were. The two noncharacters never occur in text, and with one behind
// it a `<` opens no tag. Hex holds nothing any raw pass reacts to.

/** Comment, deletion, insertion open/close, highlight open/close, and a delimiter that is only text. */
type PlaceholderKind = 'c' | 'd' | 'i' | 'I' | 'm' | 'M' | 'l';

const placeholder = (kind: PlaceholderKind, payload = ''): string =>
    `<\uFDD0${kind}${Buffer.from(payload, 'utf8').toString('hex')}\uFDD1>`;
const payloadOf = (hex: string): string => Buffer.from(hex, 'hex').toString('utf8');

const PLACEHOLDER = '<\\uFDD0([cdiImMl])([0-9a-f]*)\\uFDD1>';
/** A run of comments and deletions, each with the blanks after it. */
const NOTES       = '(?:<\\uFDD0[cd][0-9a-f]*\\uFDD1>[ \\t]*)+';

/** What was typed, for a placeholder that ends up somewhere no mark can be drawn. */
const TYPED: Record<PlaceholderKind, (payload: string) => string> = {
    c: p => `{>> ${p} <<}`, d: p => `{-- ${p} --}`,
    l: p => p,
    i: () => '{++', I: () => '++}', m: () => '{==', M: () => '==}',
};

const CLOSER_OF = { i: 'I', m: 'M' } as const;
const TAG_OF    = { i: 'ins', m: 'mark' } as const;

// ── Scanning ──────────────────────────────────────────────────────────────────

interface Mark {
    /** `literal`: a delimiter that marks nothing. Kept, so that markdown-it-attrs does not take `{++ x ++}` for attributes. */
    kind: ReviewMarkKind | 'literal';
    /** The whole mark, delimiters included, and the part between them. */
    start: number; end: number;
    from: number;  to: number;
    children: Mark[];
    /** A substitution's `~>`: its offset, and how many children stand before it. */
    arrow?: { at: number; children: number };
}

/** What the block parser knows about each line of a body. */
interface LineInfo {
    /** Part of a fenced or indented code block, or of a formula block. */
    code: boolean;
    /** Part of a raw HTML block, where backslashes and `$` mean nothing. */
    html: boolean;
    /** A row of a pipe table: an unescaped `|` ends what is inline before it. */
    row: boolean;
    /** Lines with the same number are one paragraph; inline constructs do not cross. */
    segment: number;
}

function describeLines(count: number, tokens: readonly Token[], fenced: readonly boolean[]): LineInfo[] {
    const lines = Array.from({ length: count }, (_, i): LineInfo =>
        ({ code: fenced[i] ?? false, html: false, row: false, segment: -1 - i }));
    tokens.forEach((token, n) => {
        if (!token.map) return;
        for (let i = token.map[0]; i < token.map[1] && i < count; i++) {
            if (token.type === 'fence' || token.type === 'code_block' || token.type === 'math_block') lines[i].code = true;
            else if (token.type === 'html_block') { lines[i].html = true; lines[i].segment = n; }
            else if (token.type === 'inline') lines[i].segment = n;
            else if (token.type === 'tr_open') lines[i].row = true;
        }
    });
    return lines;
}

/** Deeper than any review goes; it keeps the recursion below off the end of the call stack. */
const MAX_NESTING = 50;
/** How many marks one text may be warned about by name. */
const MAX_COMPLAINTS = 10;

const RAW_ELEMENT_RE = /<(pre|code|kbd|samp|script|style|textarea)\b[^>]*>/iy;
const TAG_RE         = /<\/?[A-Za-z][\w-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/y;
const AUTOLINK_RE    = /<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^\s<>]*>/y;

function matchAt(re: RegExp, text: string, pos: number): RegExpExecArray | null {
    re.lastIndex = pos;
    return re.exec(text);
}

/** A mark's opening words, for a message. */
function excerpt(text: string, pos: number): string {
    const line = text.slice(pos, pos + 60).split(/\r?\n/)[0].trim();
    return line.length > 40 ? `${line.slice(0, 40)}...` : line;
}

/**
 * Finds the marks in `text`, nested ones inside their parents.
 *
 * Code wins over a mark, as it does over all inline Markdown: fenced and
 * indented blocks, code spans, `<pre>`/`<code>` elements, formulas, comments
 * and the inside of a tag are stepped over. An opener with no closer is left as
 * typed, with a warning; so is a closer with no opener, without one.
 */
function scan(text: string, info: readonly LineInfo[]): Mark[] {
    const starts = [0];
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    const lineEnd = (line: number): number => line + 1 < starts.length ? starts[line + 1] - 1 : text.length;

    /** The line `pos` is on. Only ever asked about positions at or after the last answer's line. */
    let line = 0;
    const seek = (pos: number): number => {
        while (line + 1 < starts.length && starts[line + 1] <= pos) line++;
        return line;
    };
    const isCode = (pos: number): boolean => {
        let k = line;
        while (k + 1 < starts.length && starts[k + 1] <= pos) k++;
        return info[k].code;
    };
    /** Where the inline text around `pos` ends: its paragraph, or its table cell. */
    const segmentEnd = (pos: number): number => {
        const here = info[line];
        if (here.row) {
            const cell = /(?:\\[\s\S]|[^\\|\n])*/y;
            cell.lastIndex = pos;
            return Math.min(pos + cell.exec(text)![0].length, lineEnd(line));
        }
        let k = line;
        while (k + 1 < info.length && info[k + 1].segment === here.segment) k++;
        return lineEnd(k);
    };

    interface Open { kind: ReviewMarkKind; start: number; children: Mark[]; arrow?: Mark['arrow'] }
    const root: Mark[] = [];
    const stack: Open[] = [];
    const siblings = (): Mark[] => stack.length ? stack[stack.length - 1].children : root;
    let complaints = 0;
    const complain = (start: number, why: string): void => {
        if (++complaints <= MAX_COMPLAINTS) log(`WARNING: Review mark "${excerpt(text, start)}" ${why}; it is left as typed`);
    };
    const abandon = (open: Open, why: string): void => {
        complain(open.start, why);
        siblings().push(literalAt(open.start), ...open.children);
    };
    const literalAt = (start: number): Mark =>
        ({ kind: 'literal', start, end: start + 3, from: start, to: start + 3, children: [] });

    const next = /[\\`$<{+\-=~\n]/g;
    let pos = 0;
    if (info[0]?.code) pos = codeEnd(0);
    while (pos < text.length) {
        next.lastIndex = pos;
        const hit = next.exec(text);
        if (!hit) break;
        pos = hit.index;
        const ch = text[pos];
        const at = info[seek(pos)];

        if (ch === '\n') {
            pos++;
            if (info[line + 1]?.code) pos = codeEnd(line + 1);
            continue;
        }
        if (ch === '\\') { pos += at.html || text[pos + 1] === '\n' ? 1 : 2; continue; }
        if (ch === '`')  { pos = codeSpanEnd(pos); continue; }
        if (ch === '$' && !at.html) { pos = mathEnd(pos); continue; }
        if (ch === '<')  { pos = markupEnd(pos, at.html); continue; }

        const three = text.slice(pos, pos + 3);
        const opener = ch === '{' ? REVIEW_DELIMITERS.find(d => d.open === three) : undefined;
        if (opener && text[pos + 3] !== '}' && text[pos - 1] !== '{') {
            if (opener.kind === 'comment') { pos = comment(pos); continue; }
            if (stack.length >= MAX_NESTING) {
                // The outermost has gone longest without a closer.
                const [oldest] = stack.splice(0, 1);
                complain(oldest.start, 'holds too many open marks');
                root.push(literalAt(oldest.start), ...oldest.children);
            }
            stack.push({ kind: opener.kind, start: pos, children: [] });
            pos += 3;
            continue;
        }
        const closer = REVIEW_DELIMITERS.find(d => d.close === three);
        if (closer && close(closer.kind, pos)) { pos += 3; continue; }

        const top = stack[stack.length - 1];
        if (top?.kind === 'substitution' && !top.arrow && text.startsWith('~>', pos)) {
            top.arrow = { at: pos, children: top.children.length };
            pos += 2;
            continue;
        }
        pos++;
    }
    while (stack.length) abandon(stack.pop()!, 'is never closed');
    if (complaints > MAX_COMPLAINTS) log(`WARNING: ${complaints - MAX_COMPLAINTS} more review marks are left as typed`);
    return root;

    function codeEnd(from: number): number {
        let k = from;
        while (k < info.length && info[k].code) k++;
        return k < starts.length ? starts[k] : text.length;
    }

    function codeSpanEnd(from: number): number {
        const run = matchAt(/`+/y, text, from)![0].length;
        const close = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, 'g');
        close.lastIndex = from + run;
        const m = close.exec(text.slice(0, segmentEnd(from)));
        return m ? m.index + run : from + run;
    }

    function mathEnd(from: number): number {
        const rest = text.slice(from, segmentEnd(from));
        const display = rest.startsWith('$$') ? rest.indexOf('$$', 2) : -1;
        const formula = display > 0 ? rest.slice(0, display + 2) : rest.startsWith('$$') ? null : inlineMath(rest, 0);
        // Two amounts can look like a formula (`$5 ... 6$`). No formula holds a
        // comment, so a comment between them says it is none.
        if (formula && !formula.includes('{>>')) return from + formula.length;
        return from + (rest.startsWith('$$') ? 2 : 1);
    }

    /** The end of a comment, raw element, autolink or tag at a `<`; just past the `<` when it is none. */
    function markupEnd(from: number, html: boolean): number {
        if (text.startsWith('<!--', from)) {
            const end = text.indexOf('-->', from + 4);
            return end === -1 ? from + 4 : end + 3;
        }
        const raw = matchAt(RAW_ELEMENT_RE, text, from);
        if (raw) {
            const close = new RegExp(`</${raw[1]}\\s*>`, 'gi');
            close.lastIndex = from + raw[0].length;
            const end = close.exec(text);
            if (end && (html || end.index < segmentEnd(from))) {
                if (!html) for (const m of text.slice(from, end.index).matchAll(/\{(?:>>|==|\+\+|--|~~)/g))
                    siblings().push(literalAt(from + m.index));
                return end.index + end[0].length;
            }
        }
        const tag = matchAt(AUTOLINK_RE, text, from) ?? matchAt(TAG_RE, text, from);
        return from + (tag ? tag[0].length : 1);
    }

    /** Reads the comment that opens at `from`: raw text up to the first `<<}`. Returns where to go on. */
    function comment(from: number): number {
        const ends = /\{>>|<<\}/g;
        ends.lastIndex = from + 3;
        let m: RegExpExecArray | null;
        while ((m = ends.exec(text)) && isCode(m.index)) { /* a delimiter shown in a code block */ }
        if (!m || m[0] === '{>>') {
            abandon({ kind: 'comment', start: from, children: [] }, 'is never closed');
            return from + 3;
        }
        if (m.index > from + 3)
            siblings().push({ kind: 'comment', start: from, end: m.index + 3, from: from + 3, to: m.index, children: [] });
        return m.index + 3;
    }

    /** Closes the nearest open mark of `kind`. Marks opened inside it and never closed are left as typed. */
    function close(kind: ReviewMarkKind, at: number): boolean {
        if (!stack.some(open => open.kind === kind)) return false;
        while (stack[stack.length - 1].kind !== kind) abandon(stack.pop()!, 'is never closed');
        const open = stack.pop()!;
        const from = open.start + 3;
        if (at <= from) siblings().push(...open.children);          // `{++++}`: nothing in it
        else if (kind === 'substitution' && !open.arrow) abandon(open, 'has no "~>" between the old and the new text');
        else siblings().push({ kind, start: open.start, end: at + 3, from, to: at, children: open.children, arrow: open.arrow });
        return true;
    }
}

function countMarks(marks: readonly Mark[]): number {
    return marks.reduce((n, m) => n + (m.kind === 'literal' ? 0 : 1) + countMarks(m.children), 0);
}

// ── Lowering ──────────────────────────────────────────────────────────────────

/** Text on one line per paragraph: a comment written over several lines, without its quote prefixes. */
function reflow(text: string, quoted: number): string {
    const prefix = new RegExp(`^(?:[ \\t]*>){1,${Math.max(1, quoted)}}`);
    return text.split(/\r?\n/)
        .map((l, i) => (i && quoted ? l.replace(prefix, '') : l).trim())
        .join('\n').trim()
        .replace(/\n{2,}/g, '\0').replace(/\n/g, ' ').replace(/\0/g, '\n');
}

/** Replaces the marks found by `scan` with placeholders. */
class Lowering {
    constructor(private readonly text: string) {}

    /** `text[from, to)` with its marks lowered. `top` when a mark in it may stand as a block of its own. */
    live(marks: readonly Mark[], from: number, to: number, top = false): string {
        let out = '';
        let at = from;
        marks.forEach((mark, k) => {
            out += this.text.slice(at, mark.start);
            at = mark.end;
            const block = top && this.standsAlone(marks, k) ? this.asBlock(mark) : null;
            out = block === null ? out + this.asInline(mark) : out.replace(/[ \t]*$/, '') + block;
        });
        return out + this.text.slice(at, to);
    }

    /** What `text[from, to)` said, as plain Markdown; the comments in it go to `notes`. */
    private plain(marks: readonly Mark[], from: number, to: number, notes: string[]): string {
        let out = '';
        let at = from;
        for (const mark of marks) {
            out += this.text.slice(at, mark.start);
            at = mark.end;
            if (mark.kind === 'comment') { notes.push(this.comment(mark)); continue; }
            if (mark.kind === 'literal') { out += this.text.slice(mark.start, mark.end); continue; }
            const [, now] = this.sides(mark);
            out += this.plain(now.marks, now.from, now.to, notes);
        }
        return out + this.text.slice(at, to);
    }

    /** The old and the new text of a mark; for anything but a substitution they are the same. */
    private sides(mark: Mark): [Side, Side] {
        const whole = { marks: mark.children, from: mark.from, to: mark.to };
        if (!mark.arrow) return [whole, whole];
        return [
            { marks: mark.children.slice(0, mark.arrow.children), from: mark.from, to: mark.arrow.at },
            { marks: mark.children.slice(mark.arrow.children), from: mark.arrow.at + 2, to: mark.to },
        ];
    }

    private comment(mark: Mark): string {
        return placeholder('c', reflow(this.text.slice(mark.from, mark.to), this.quoteDepth(mark.start)));
    }

    /** How many `>` open the line `pos` is on. */
    private quoteDepth(pos: number): number {
        const line = this.text.slice(this.text.lastIndexOf('\n', pos - 1) + 1, pos);
        return (/^(?:[ \t]*>)*/.exec(line)![0].match(/>/g) ?? []).length;
    }

    /** Whether only blanks and quote signs stand before the mark on its first line, and only blanks and comments after it. */
    private standsAlone(marks: readonly Mark[], k: number): boolean {
        const lineStart = this.text.lastIndexOf('\n', marks[k].start - 1) + 1;
        if (marks[k].start > 0 && /[^ \t>]/.test(this.text.slice(lineStart, marks[k].start))) return false;
        let at = marks[k].end;
        for (let n = k + 1; ; n++) {
            at += matchAt(/[ \t]*/y, this.text, at)![0].length;
            if (at >= this.text.length || matchAt(/\r?\n/y, this.text, at)) return true;
            if (marks[n]?.kind !== 'comment' || marks[n].start !== at) return false;
            at = marks[n].end;
        }
    }

    private asInline(mark: Mark): string {
        if (mark.kind === 'comment') return this.comment(mark);
        if (mark.kind === 'literal') return placeholder('l', this.text.slice(mark.start, mark.end));
        const [was, now] = this.sides(mark);
        const notes: string[] = [];
        const pieces: string[] = [];
        if (mark.kind === 'deletion' || mark.kind === 'substitution') {
            const old = reflow(this.plain(was.marks, was.from, was.to, notes), this.quoteDepth(mark.start)).replace(/\n/g, ' ');
            if (old || !notes.length && mark.kind === 'deletion') pieces.push(placeholder('d', old || ' '));
        }
        if (mark.kind !== 'deletion') {
            const text = this.live(now.marks, now.from, now.to);
            const [open, close] = mark.kind === 'highlight' ? ['m', 'M'] as const : ['i', 'I'] as const;
            if (text.trim() || mark.kind !== 'substitution')
                pieces.push(placeholder(open) + (text.trim() || ' ') + placeholder(close));
        }

        // Blanks inside the delimiters are the text's, not the mark's: they go
        // outside the element, so the tint covers words only. None is added
        // where there is one already, or against punctuation, since `{++ x ++}.`
        // is a way of writing the mark and not a wish for a space.
        const inner  = this.text.slice(mark.from, mark.to);
        const before = this.text[mark.start - 1] ?? '\n';
        const after  = this.text[mark.end] ?? '\n';
        const lead   = /^\s/.test(inner) && !/[\s([{"'|>]/.test(before) ? ' ' : '';
        const trail  = /\s$/.test(inner) && !/[\s.,;:!?)\]{}"'|<]/.test(after) ? ' ' : '';
        const gap    = mark.arrow && (/\s$/.test(this.text.slice(was.from, was.to)) || /^\s/.test(this.text.slice(now.from, now.to))) ? ' ' : '';
        return lead + pieces.join(gap) + notes.join('') + trail;
    }

    /**
     * A mark with its lines to itself that holds more than a paragraph: whole
     * blocks, or rows of a table. Null when an inline mark can hold it.
     */
    private asBlock(mark: Mark): string | null {
        if (mark.kind === 'comment' || mark.kind === 'literal') return null;
        const [was, now] = this.sides(mark);
        const notes: string[] = [];
        const prefix = this.text.slice(this.text.lastIndexOf('\n', mark.start - 1) + 1, mark.start);
        const blank  = prefix.trimEnd();
        const dedent = (s: string): string => s.split(/\r?\n/)
            .map(l => l.startsWith(prefix) ? l.slice(prefix.length) : (l.startsWith(blank) ? l.slice(blank.length) : l).trimStart()).join('\n')
            .replace(/^(?:[ \t]*\n)+/, '').trimEnd();
        const old  = mark.kind === 'deletion' || mark.kind === 'substitution'
            ? dedent(this.plain(was.marks, was.from, was.to, notes)) : '';
        const text = mark.kind === 'deletion' ? '' : dedent(this.live(now.marks, now.from, now.to));
        const parts = [old, text].filter(s => s.trim());
        const indented = (s: string): string => s.split('\n').map(l => l ? prefix + l : blank).join('\n');

        if (parts.length && parts.every(isRows)) {
            const [open, close] = mark.kind === 'highlight' ? ['m', 'M'] as const : ['i', 'I'] as const;
            const rows = [
                ...mapRows(old,  cell => placeholder('d', cell)),
                ...mapRows(text, cell => placeholder(open) + cell + placeholder(close)),
            ];
            return indented(rows.join('\n')).slice(blank.length) + notes.join('');
        }
        if (parts.every(s => isOneParagraph(s.trim()))) return null;

        const blocks: string[] = [];
        if (old.trim()) blocks.push(markBlocks(old, 'del', 'rev-removed review-block'));
        if (text.trim()) blocks.push(mark.kind === 'highlight'
            ? `<div class="review-marked review-block">\n\n${text}\n\n</div>`
            : markBlocks(text, 'ins', 'rev-added review-block'));
        if (notes.length) blocks.push(notes.join(' '));
        return `\n${indented(blocks.join('\n\n'))}\n${blank}\n${prefix}`;
    }
}

interface Side { marks: readonly Mark[]; from: number; to: number }

/** Whether every line of `text` is a `| … |` row, with no table of its own around it. */
function isRows(text: string): boolean {
    return text.split('\n').every(l => /^\s*\|.*\|\s*$/.test(l)) && isOneParagraph(text.trim());
}

function mapRows(text: string, cell: (content: string) => string): string[] {
    if (!text.trim()) return [];
    return text.split('\n').map(row => `| ${tableCells(row).map(c => c ? cell(c) : c).join(' | ')} |`);
}

// ── Lines whose syntax fills the line ─────────────────────────────────────────

/**
 * What a comment behind it would switch off: a directive, a container or
 * admonition opener, a rule, a link reference or abbreviation definition, and a
 * lone attribute block all have to be the whole line. Commenting on an
 * `[!include]` must not stop it from including.
 */
const WHOLE_LINE_RE = new RegExp([
    '\\[![\\w-]+\\](?:\\([^)]*\\))?',
    ':{3,}.*', '!!![ \\t]+\\w.*',
    '([-*_])(?:[ \\t]*\\1){2,}',
    '\\*\\[[^\\]]+\\]:.*', '\\[(?![\\^!])[^\\]]+\\]:[ \\t]*\\S.*',
    '\\{[^{}]*\\}',
].map(s => `(?:${s})`).join('|').replace(/^/, '^(?:').replace(/$/, ')$'), 'i');

const DEFINITION_RE = /^(?:\*\[[^\]]+\]:|\[(?![\^!])[^\]]+\]:)/;

/** Moves notes out of the places on a line where they would break what is there. */
function settleNotes(body: string): string {
    // In a link's destination there is nothing to draw on: the new address counts.
    const withLinks = body.replace(/\]\(([^()\n]*)\)/g, (m, target: string) =>
        target.includes('\uFDD0') ? `](${stripReviewMarks(target)})` : m);

    const notes = new RegExp(NOTES, 'g');
    // `text {.class} NOTE` becomes `text NOTE {.class}`: markdown-it-attrs reads
    // a block's attributes only at its very end. One written against a closing
    // delimiter (`*word*{.class}`) belongs to that element and stays.
    const attrs = new RegExp(`(?<=(\\S))([ \\t]*)(\\{[^{}\\n]*\\})[ \\t]*(${NOTES})(?=\\r?$|\\|)`, 'gm');
    const lines = withLinks.replace(attrs, (m, prev: string, space: string, block: string, note: string) =>
        !space && /[*_`)\]~=+^>]/.test(prev) ? m : ` ${note.trimEnd()} ${block}`).split('\n');

    const out: string[] = [];
    for (const raw of lines) {
        if (!raw.includes('\uFDD0')) { out.push(raw); continue; }
        const line = raw.replace(/\r$/, '');
        const eol  = raw.slice(line.length);
        const own  = (line.match(notes) ?? []).map(s => s.trim()).join(' ');
        const [, prefix, rest] = /^([ \t>]*)(.*)$/.exec(line)!;
        const bare = rest.replace(notes, '').trim();
        const definition = DEFINITION_RE.test(bare);

        if ((own || definition) && WHOLE_LINE_RE.test(bare)) {
            out.push(prefix + (definition ? stripReviewMarks(bare) : bare) + eol);
            if (own) {
                const blank = prefix.trimEnd() + eol;
                out.push(blank, prefix + (bare.startsWith('!!!') ? '    ' : '') + own + eol, blank);
            }
            continue;
        }
        // A note on a table's delimiter row goes to the header above it, and one
        // outside a row's outer pipes goes into the cell beside it, where it
        // would otherwise be a cell too many and dropped.
        const above = out[out.length - 1];
        if (own && /^[|:\- \t]*-[|:\- \t]*$/.test(bare) && bare.includes('|') && above?.includes('|')) {
            const header = above.replace(/\r$/, '').trimEnd();
            out[out.length - 1] = (/[^\\]\|$/.test(header) ? `${header.slice(0, -1)}${own} |` : `${header} ${own}`) + eol;
            out.push(prefix + bare + eol);
            continue;
        }
        out.push(line
            .replace(new RegExp(`^([ \\t>]*)(${NOTES})\\|(?=.*\\|)`), (_m, p: string, note: string) => `${p}| ${note}`)
            .replace(new RegExp(`^([ \\t>]*\\|.*[^\\\\])\\|[ \\t]*(${NOTES})$`), (_m, row: string, note: string) => `${row}${note.trimEnd()} |`)
            + eol);
    }
    return out.join('\n');
}

/**
 * Replaces the review marks in a raw Markdown body with placeholders, and adds
 * their number to `tally`. Runs before every other pass over that body.
 *
 * @param structure The body's block tokens, and which of its lines are fenced,
 *                  from the caller's own parser (`markdown.ts`): asked for only
 *                  when the body can hold a mark.
 */
export function lowerReviewMarks(
    body: string,
    tally: ReviewTally,
    structure: (body: string) => { tokens: readonly Token[]; fenced: readonly boolean[] },
): string {
    if (!mayHaveReviewMarks(body)) return body;
    const { tokens, fenced } = structure(body);
    const marks = scan(body, describeLines(body.split('\n').length, tokens, fenced));
    if (!marks.length) return body;
    tally.marks += countMarks(marks);
    return settleNotes(new Lowering(body).live(marks, 0, body.length, true));
}

/** A lowered text as it reads with its changes accepted and its comments gone. */
export function stripReviewMarks(lowered: string): string {
    return lowered.replace(new RegExp(`[ \\t]*<\\uFDD0c[0-9a-f]*\\uFDD1>|${PLACEHOLDER}`, 'g'),
        (_m, kind: PlaceholderKind | undefined, hex: string) => kind === 'l' ? payloadOf(hex) : '');
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function commentHtml(text: string, lang: string): string {
    const label = setAttr('<span>', 'class', 'review-comment-label');
    const open  = setAttr(setAttr('<span>', 'role', 'note'), 'class', 'review-comment');
    const body  = escHtml(text).replace(/\n/g, '<br>');
    // The blank belongs inside the label: behind it, WeasyPrint moves the whole
    // note to the next line instead of filling up the one it starts on.
    return `${open}${label}${escHtml(documentLabels(lang).reviewComment)}: </span>${body}</span>`;
}

/** Deleted text, struck. It has been made inert, so rendering it can only ever yield text, emphasis and code. */
function deletionHtml(md: MarkdownIt.MarkdownIt, text: string): string {
    return `<del>${md.renderInline(neutraliseText(text), {})}</del>`;
}

/** Placeholders inside text that is HTML already (an HTML block, a title), as elements. */
function placeholdersToHtml(md: MarkdownIt.MarkdownIt, html: string, lang: string): string {
    if (!html.includes('\uFDD0')) return html;
    const all  = new RegExp(PLACEHOLDER, 'g');
    const open: string[] = [];
    let balanced = true;
    for (const [, kind] of html.matchAll(all)) {
        if (kind === 'i' || kind === 'm') open.push(CLOSER_OF[kind]);
        else if (kind === 'I' || kind === 'M') balanced = open.pop() === kind && balanced;
    }
    if (open.length) balanced = false;
    return html.replace(all, (_m, kind: PlaceholderKind, hex: string) => {
        if (kind === 'c') return commentHtml(payloadOf(hex), lang);
        if (kind === 'd') return deletionHtml(md, payloadOf(hex));
        if (kind === 'l') return escHtml(payloadOf(hex));
        if (!balanced) return TYPED[kind]('');
        const tag = kind === 'i' || kind === 'I' ? 'ins' : 'mark';
        return kind === 'i' || kind === 'm' ? `<${tag}>` : `</${tag}>`;
    });
}

/**
 * The last line of defence: a placeholder still in the finished HTML stands
 * where the scanner and the renderer disagreed about what is code. It becomes
 * what was typed, escaped, so it is text wherever it is.
 */
export function restoreReviewMarks(html: string): string {
    if (!html.includes('\uFDD0')) return html;
    return html.replace(new RegExp(PLACEHOLDER, 'g'),
        (_m, kind: PlaceholderKind, hex: string) => escHtml(TYPED[kind](payloadOf(hex))));
}

/** The inline rule: one placeholder, or an opening one with everything up to its closing one. */
function reviewInlineRule(state: StateInline, silent: boolean): boolean {
    if (state.src.charCodeAt(state.pos) !== 0x3C || state.src.charCodeAt(state.pos + 1) !== 0xFDD0) return false;
    const found = matchAt(new RegExp(PLACEHOLDER, 'y'), state.src, state.pos);
    const end   = state.pos + (found?.[0].length ?? 0);
    if (!found || end > state.posMax) return false;
    if (silent) { state.pos = end; return true; }

    const kind = found[1] as PlaceholderKind;
    if (kind === 'c' || kind === 'd') {
        const token = state.push(kind === 'c' ? 'review_comment' : 'review_deletion', '', 0);
        token.content = payloadOf(found[2]);
        state.pos = end;
        return true;
    }

    const closeAt = kind === 'i' || kind === 'm' ? matchingClose(state.src, end, state.posMax, kind) : -1;
    if (closeAt === -1) {
        if (kind === 'i' || kind === 'm') {
            log(`WARNING: Review mark "${TYPED[kind]('')}${excerpt(stripReviewMarks(state.src.slice(end)), 0)}" does not end in the paragraph,`
                + ' list item or table cell it starts in; it is left as typed. Give it lines of its own to mark whole blocks');
        }
        // The token of an escaped character: text, and none of markdown-it-attrs' business.
        const text = state.push('text_special', '', 0);
        text.content = text.markup = TYPED[kind](payloadOf(found[2]));
        text.info = 'escape';
        state.pos = end;
        return true;
    }

    const max = state.posMax;
    const tag = TAG_OF[kind as 'i' | 'm'];
    state.push(`review_${tag}_open`, tag, 1);
    state.pos = end;
    state.posMax = closeAt;
    state.md.inline.tokenize(state);
    state.push(`review_${tag}_close`, tag, -1);
    state.pos = closeAt + placeholder(CLOSER_OF[kind as 'i' | 'm']).length;
    state.posMax = max;
    return true;
}

function matchingClose(src: string, from: number, max: number, kind: 'i' | 'm'): number {
    const both = new RegExp(`${placeholder(kind)}|${placeholder(CLOSER_OF[kind])}`, 'g');
    both.lastIndex = from;
    let depth = 1;
    let m: RegExpExecArray | null;
    while ((m = both.exec(src)) && m.index + m[0].length <= max) {
        depth += m[0] === placeholder(kind) ? 1 : -1;
        if (depth === 0) return m.index;
    }
    return -1;
}

const isNote    = (t: Token): boolean => t.type === 'review_comment' || t.type === 'review_deletion';
const isWrapper = (t: Token): boolean => /^review_(?:ins|mark)_(?:open|close)$/.test(t.type);
/** Nothing to read: blanks, or an attribute block markdown-it-attrs is about to take. */
const isEmpty   = (t: Token): boolean => t.type === 'softbreak' || t.type === 'text' && /^\s*(?:\{[^{}]*\}\s*)*$/.test(t.content);

/** `children` without their notes, and without the double blank a note leaves behind. */
function withoutNotes(children: readonly Token[]): Token[] {
    const kept: Token[] = [];
    let removed = false;
    for (const child of children) {
        if (isNote(child)) { removed = true; continue; }
        const last = kept[kept.length - 1];
        if (removed && last?.type === 'text' && (child.type !== 'text' || /^\s/.test(child.content))) last.content = last.content.trimEnd();
        removed = false;
        kept.push(child);
    }
    const last = kept[kept.length - 1];
    if (removed && last?.type === 'text') last.content = last.content.trimEnd();
    return kept;
}

/**
 * The core rule, right after inline parsing and before anything reads the
 * result (attributes, anchors, captions).
 *
 * A comment or a deletion is no part of a heading or a caption, and both are
 * read back as text: by the slugger, the TOC, the lists of tables and figures,
 * the PDF outline and the running header. So it moves into a paragraph of its
 * own behind the block. A heading with nothing left is a deleted heading, and
 * goes. A figure is a paragraph with one image and nothing else (that is what
 * gets a caption number), so its notes go before it and its tint onto the image.
 */
function settleTokens(state: StateCore, lang: string): void {
    const out: Token[] = [];
    const { tokens } = state;
    const html = (s: string): string => placeholdersToHtml(state.md, s, lang);

    const paragraph = (notes: Token[], like: Token): Token[] => {
        if (!notes.length) return [];
        const open   = new state.Token('paragraph_open', 'p', 1);
        const inline = new state.Token('inline', '', 0);
        const close  = new state.Token('paragraph_close', 'p', -1);
        open.attrSet('class', 'review-notes');
        open.level  = close.level = like.level;
        inline.level = like.level + 1;
        for (const t of [open, inline, close]) { t.block = true; t.map = like.map; }
        inline.children = notes.flatMap((note, k) => {
            if (!k) return [note];
            const space = new state.Token('text', '', 0);
            space.content = ' ';
            return [space, note];
        });
        return [open, inline, close];
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type === 'html_block') token.content = html(token.content);
        else if (token.type.startsWith('container_')) token.info = html(token.info);
        else if (token.type === 'admonition_open' || token.type === 'alert_open') {
            const meta = token.meta as Record<string, unknown>;
            for (const key of ['title', 'customTitle']) if (typeof meta[key] === 'string') meta[key] = html(meta[key]);
        }

        const inline = tokens[i + 1];
        const children = inline?.type === 'inline' ? inline.children : null;
        const isBlock = token.type === 'heading_open' || token.type === 'paragraph_open' && !token.hidden;
        if (!children?.some(t => isNote(t) || isWrapper(t))) { out.push(token); continue; }

        tintImages(children);
        const notes = children.filter(isNote);
        if (token.type === 'heading_open') {
            const kept = withoutNotes(children);
            if (kept.every(t => isEmpty(t) || isWrapper(t))) out.push(...paragraph(notes, token));
            else {
                inline.children = kept;
                out.push(token, inline, tokens[i + 2], ...paragraph(notes, token));
            }
            i += 2;
        } else if (isBlock && notes.length && /^(?:Table|Figure):\s/.test(inline.content)) {
            inline.children = withoutNotes(children);
            out.push(token, inline, tokens[i + 2], ...paragraph(notes, token));
            i += 2;
        } else if (isBlock && isFigure(children)) {
            inline.children = withoutNotes(children).filter(t => !isWrapper(t) && !(t.type === 'text' && !t.content.trim()));
            out.push(...paragraph(notes, token), token);
        } else {
            out.push(token);
        }
    }
    state.tokens = out;
}

function isFigure(children: readonly Token[]): boolean {
    const rest = children.filter(t => !isNote(t) && !isWrapper(t) && !isEmpty(t));
    return rest.length === 1 && rest[0].type === 'image';
}

/** A tint behind an image is invisible, so an image inside a mark says so itself. */
function tintImages(children: readonly Token[]): void {
    const open: string[] = [];
    for (const t of children) {
        if (isWrapper(t)) { if (t.nesting === 1) open.push(t.tag); else open.pop(); }
        else if (t.type === 'image' && open.length) t.attrJoin('class', open.includes('ins') ? 'review-image-added' : 'review-image-marked');
    }
}

/** Teaches a parser the placeholders of `lowerReviewMarks`. */
export function registerReviewMarks(md: MarkdownIt.MarkdownIt, lang: string): void {
    md.inline.ruler.after('text', 'review_marks', reviewInlineRule);
    md.core.ruler.after('inline', 'review_marks', state => settleTokens(state, lang));
    md.renderer.rules.review_comment  = (tokens, idx) => commentHtml(tokens[idx].content, lang);
    md.renderer.rules.review_deletion = (tokens, idx) => deletionHtml(md, tokens[idx].content);
}

// ── Warnings and styles ───────────────────────────────────────────────────────

/**
 * What to say about marks in a document that says it is released: a review is
 * the normal state of a document in work, and must be settled in one that is not.
 */
export function reviewMarkWarnings(marks: number, status: string | null): string[] {
    if (!marks || !isReleasedStatus(status)) return [];
    return [`WARNING: ${marks} review mark${marks === 1 ? ' is' : 's are'} still in the document, but Status is ${status}`];
}

/** The styles the review marks of a rendered document need, or '' when it has none. */
export function buildReviewCss(html: string): string {
    if (!/class="[^"]*\breview-(?:comment|notes|block|image)/.test(html)) return '';
    // Whole blocks take the change bars of a redline, which brings its own.
    const bars = /class="[^"]*\breview-block/.test(html) && !hasRedline(html) ? `${REDLINE_CSS}\n` : '';
    return `${bars}${REVIEW_CSS}`;
}

/**
 * Added and removed text needs nothing here: it is `<ins>`, `<del>` and
 * `<mark>`, which every theme tints. A comment is a tinted note in the line,
 * smaller than the text and upright and regular whatever it stands in, in the
 * theme's own colour, and it breaks over lines like the words around it. The bar
 * and the space beside it are the label's: with any width of its own on the
 * left or right, WeasyPrint starts one long note in two on a new line.
 */
const REVIEW_CSS = `<style>
/* ── Review marks ──────────────────────────────────────── */
.review-comment {
    font-size: 0.8em;
    font-weight: 400;
    font-style: normal;
    line-height: 1.3;
    text-transform: none;
    letter-spacing: normal;
    text-align: left;
    color: inherit;
    background: rgba(127, 127, 127, 0.12);
    border: solid var(--brand-main, currentColor);
    border-width: 0.5px 0;
    padding: 0.15em 0;
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
}
.review-comment-label {
    font-weight: 700;
    color: var(--brand-main, currentColor);
    border-left: 3px solid var(--brand-main, currentColor);
    padding: 0.15em 0 0.15em 0.4em;
}
/* An underline or a strike runs through everything inline inside it, except a box. */
ins .review-comment,
del .review-comment { display: inline-block; }
.review-notes { margin-top: 0.2em; }
.review-marked {
    background: rgba(250, 204, 21, 0.18);
    border-left: 3px solid rgba(202, 138, 4, 0.8);
    padding: 0.1em 0.7em;
    margin-left: calc(-0.7em - 3px);
}
img.review-image-added  { outline: 3px solid rgba(34, 134, 58, 0.7); }
img.review-image-marked { outline: 3px solid rgba(202, 138, 4, 0.8); }
@media (prefers-color-scheme: dark) {
  .review-comment, .review-comment-label { border-color: currentColor; }
  .review-comment-label { color: inherit; }
}
</style>`;

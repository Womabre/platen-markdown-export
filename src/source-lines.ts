import type MarkdownIt from 'markdown-it';
import { hasAttr, setAttr } from './attributes';
import { escHtml } from './frontmatter';

/**
 * Where the rendered elements `--lint` reports on came from, as lines of the
 * file being linted.
 *
 * The render is not a straight line from the file: the frontmatter is cut off,
 * includes add lines and variables can. So the body is followed through those
 * steps line by line, and the headings, images, tables and links of the render
 * carry their line as an attribute, which lint.ts reads back. An export never
 * asks for this, and its HTML carries no marker.
 */

export const LINE_ATTR = 'data-platen-line';
export const INCLUDE_ATTR = 'data-platen-include';

/** A 1-based line in the linted file, and the include it arrived through, if any. */
interface LineOrigin { line: number; include?: string }

/** The line breaks markdown-it itself recognises, so token maps index these lines. */
const splitLines = (text: string): string[] => text.split(/\r\n?|\n/);

/** An opening tag lint reports on, with quoted attribute values allowed to contain `>`. */
const REPORTED_TAG = /<(?:a|img|table|h[1-6])(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>/gi;

const INCLUDE_LINE = /^[ \t]*\[!include\]\(([^)#"']+)/i;

/** Above this many line pairs the changed middle of two texts is matched by position. */
const MAX_MATCH_CELLS = 4_000_000;

/** Writes `origin` onto one tag. A new attribute goes last: `<a href=` has to stay first for the TOC rebuild. */
function markTag(tag: string, origin: LineOrigin): string {
    const put = (out: string, name: string, value: string): string => {
        if (hasAttr(out, name)) return setAttr(out, name, value);
        const end = out.endsWith('/>') ? out.length - 2 : out.length - 1;
        return `${out.slice(0, end)} ${name}="${value}"${out.slice(end)}`;
    };
    const marked = put(tag, LINE_ATTR, String(origin.line));
    return origin.include === undefined ? marked : put(marked, INCLUDE_ATTR, escHtml(origin.include));
}

/** Marks the reported tags of a stretch of raw HTML whose first line is line `first` of the text it is in. */
function markHtml(html: string, originOf: (index: number) => LineOrigin | undefined, first = 0): string {
    let seen = 0;
    let index = first;
    return html.replace(REPORTED_TAG, (tag: string, offset: number) => {
        index += splitLines(html.slice(seen, offset)).length - 1;
        seen = offset;
        const origin = originOf(index);
        return origin ? markTag(tag, origin) : tag;
    });
}

/** Marks an HTML input, whose lines are the file's own. */
export function markHtmlLines(html: string): string {
    return markHtml(html, i => ({ line: i + 1 }));
}

/** A line without what a rewriting step puts around it. */
function sameLineKey(line: string): string {
    return line.replace(/<\/?(?:ins|del)>/g, '').trim();
}

/** For each line of `next`, the line of `previous` it is, or stands in for. */
function matchLines(previous: string[], next: string[]): number[] {
    const n = next.length;
    const p = previous.length;
    const out = new Array<number>(n);
    // From the end first: what is cut off the front (the frontmatter) may share
    // lines such as `---` with the text that follows it.
    let tail = 0;
    while (tail < n && tail < p && next[n - 1 - tail] === previous[p - 1 - tail]) {
        out[n - 1 - tail] = p - 1 - tail;
        tail++;
    }
    let head = 0;
    while (head < n - tail && head < p - tail && next[head] === previous[head]) {
        out[head] = head;
        head++;
    }

    const rows = p - tail - head;
    const cols = n - tail - head;
    // Through the middle a line is still itself when a step only wrapped it: a
    // block review mark writes `para` as `<ins>para</ins>`, indented or not.
    const was = previous.map(sameLineKey);
    const now = next.map(sameLineKey);
    // The longest common run of lines through the middle; a line with no match
    // of its own takes the place it sits at between two matched ones.
    const matched = new Array<number>(cols).fill(-1);
    if (rows > 0 && cols > 0 && rows * cols <= MAX_MATCH_CELLS) {
        const lcs = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
        for (let i = rows - 1; i >= 0; i--) {
            for (let j = cols - 1; j >= 0; j--) {
                lcs[i][j] = was[head + i] === now[head + j]
                    ? lcs[i + 1][j + 1] + 1
                    : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
            }
        }
        for (let i = 0, j = 0; i < rows && j < cols;) {
            if (was[head + i] === now[head + j]) matched[j++] = head + i++;
            else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
            else j++;
        }
    }
    let expected = head;
    for (let j = 0; j < cols; j++) {
        const at = matched[j] >= 0 ? matched[j] : Math.min(expected, Math.max(head, p - tail - 1));
        out[head + j] = at;
        expected = at + 1;
    }
    return out;
}

/** Where `Token.meta` keeps the position of a link, image or raw tag in its block's text. */
const AT = 'platenAt';

type InlineRule = (state: { pos: number; tokens: Array<{ type: string; meta: unknown }> }, silent: boolean) => boolean;

/**
 * Has `md` record where in its block each link, image and raw tag starts.
 *
 * Counting the line-break tokens before an element is not enough: a code span
 * or a link title that runs over two lines swallows the break.
 */
function recordPositions(md: MarkdownIt.MarkdownIt): void {
    // The rules to wrap are only reachable through the ruler's own list.
    const ruler = md.inline.ruler as unknown as {
        __rules__: Array<{ name: string; fn: InlineRule }>;
        at(name: string, fn: InlineRule): void;
    };
    for (const name of ['link', 'image', 'autolink', 'html_inline']) {
        const rule = ruler.__rules__.find(r => r.name === name);
        if (!rule) continue;
        const original = rule.fn;
        ruler.at(name, (state, silent) => {
            const start = state.pos;
            const before = state.tokens.length;
            if (!original(state, silent)) return false;
            // Pending text is pushed first, and a link's label after the link.
            const token = silent ? undefined : state.tokens.slice(before)
                .find(t => t.type === 'link_open' || t.type === 'image' || t.type === 'html_inline');
            if (token) token.meta = { ...(token.meta as object | null), [AT]: start };
            return true;
        });
    }
}

export class SourceLines {
    private lines: string[];
    private origins: LineOrigin[];

    /** @param source The linted file as it is on disk, frontmatter included. */
    constructor(source: string) {
        this.lines = splitLines(source);
        this.origins = this.lines.map((_, i) => ({ line: i + 1 }));
    }

    /**
     * Takes in the body after a step that rewrote it. Steps may be skipped
     * between two calls: the lines are matched by their text.
     */
    follow(text: string): void {
        const next = splitLines(text);
        // Always by text, never by count: a step can add as many lines as an
        // earlier one took away, and the two texts then only look aligned.
        const at = matchLines(this.lines, next);
        this.origins = at.map(i => this.origins[i] ?? this.origins[this.origins.length - 1]);
        this.lines = next;
    }

    /**
     * Resolves the includes of `body` one directive line at a time, so that
     * what each one brings in is known to come from that line.
     *
     * @param outsideFences markdown.ts's, which decides what is a directive and
     *                      what only shows one.
     * @param resolve       Include resolution for one line.
     */
    expandIncludes(
        body: string,
        outsideFences: (body: string, transform: (text: string) => string) => string,
        resolve: (line: string) => string,
    ): string {
        this.follow(body);
        // A directive shown inside a fence is not run; this marks the lines that are not in one.
        const live = outsideFences(body, text => text.split('\n').map(() => '\0').join('\n')).split('\n');
        const lines: string[] = [];
        const origins: LineOrigin[] = [];
        body.split('\n').forEach((line, i) => {
            const directive = live[i] === '\0' ? INCLUDE_LINE.exec(line) : null;
            const expanded = directive ? resolve(line) : line;
            const origin = directive && expanded !== line
                ? { ...this.origins[i], include: directive[1].trim() }
                : this.origins[i];
            for (const part of expanded.split('\n')) {
                lines.push(part);
                origins.push(origin);
            }
        });
        const out = lines.join('\n');
        this.lines = splitLines(out);
        this.origins = origins;
        return out;
    }

    /**
     * Makes `md` mark what it renders from `markdown`, the exact text it is
     * about to be given. The parser must be one that is used for this render only.
     */
    annotate(md: MarkdownIt.MarkdownIt, markdown: string): void {
        this.follow(markdown);
        recordPositions(md);
        const originOf = (i: number): LineOrigin | undefined => this.origins[i];

        md.core.ruler.push('platen_source_lines', state => {
            // Table cells and the like carry no position of their own: they
            // take the one of the block they stand in.
            let current: number | undefined;
            for (const token of state.tokens) {
                // A footnote is moved to the end, and an inline one has no position at all.
                if (token.type === 'footnote_open') current = undefined;
                if (token.map) current = token.map[0];
                if (current === undefined) continue;

                const origin = originOf(current);
                if (!origin) continue;
                if (token.type === 'heading_open' || token.type === 'table_open') {
                    token.attrSet(LINE_ATTR, String(origin.line));
                    if (origin.include !== undefined) token.attrSet(INCLUDE_ATTR, origin.include);
                } else if (token.type === 'html_block') {
                    token.content = markHtml(token.content, originOf, current);
                } else if (token.type === 'inline') {
                    for (const child of token.children ?? []) {
                        const position = (child.meta as { [AT]?: number } | null)?.[AT];
                        if (position === undefined) continue;
                        const at = current + splitLines(token.content.slice(0, position)).length - 1;
                        const here = originOf(at);
                        if (child.type === 'html_inline') {
                            child.content = markHtml(child.content, originOf, at);
                        } else if (here) {
                            child.attrSet(LINE_ATTR, String(here.line));
                            if (here.include !== undefined) child.attrSet(INCLUDE_ATTR, here.include);
                        }
                    }
                }
            }
        });
    }
}

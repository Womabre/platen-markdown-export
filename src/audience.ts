import type MarkdownIt from 'markdown-it';
import { log } from './logger';

// ── Conditional content: `::: only <audience>` and `::: except <audience>` ───
//
// One document serves several readers, and a block says who it is for. The
// blocks an export's audience may not see are taken out of the Markdown text
// itself, before anything else reads it: an include inside one is not opened, a
// diagram is not drawn, a heading is not numbered, and the exported HTML holds
// no trace of it. CSS that hides a block would leave it in the file.
//
// Where a block starts and ends follows from a parse, not from a line scan, so a
// marker shown in a code fence is code wherever the fence is nested, and one in
// a list item belongs to that item. The markers of a block that stays are removed as well: later text
// passes splice other files into the body, and a `:::` in one of those must not
// close a block it knows nothing about.
//
// When in doubt a block is hidden, with a warning. The cost of a missing
// paragraph is a second export; the cost of an internal note in a customer's
// PDF is not.

type Token      = ReturnType<MarkdownIt.MarkdownIt['parse']>[number];
type StateBlock = Parameters<Parameters<MarkdownIt.MarkdownIt['block']['ruler']['at']>[1]>[0];

/** The reserved audience that sees every block. */
export const ALL_AUDIENCES = 'all';

const COLON_LINE = 'colon_line';

/**
 * What stands where a marker or a block was taken out between two lines of
 * text, so the two stay separate blocks. A comment does that without the side
 * effect of a blank line, which would turn a tight list into a loose one. It
 * names no audience, and `stripAudienceSeparators` removes it after the render.
 */
export const AUDIENCE_SEPARATOR = '<!--platen:audience-->';

export function stripAudienceSeparators(html: string): string {
    return html.replaceAll(`${AUDIENCE_SEPARATOR}\n`, '').replaceAll(AUDIENCE_SEPARATOR, '');
}

// ── Names and markers ─────────────────────────────────────────────────────────

/** One word. A name also ends up in a file name, so nothing in it can be a path. */
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;
const NAME_RULE = 'letters, digits, "-", "_" and "."';

/** An audience as `--audience` or the `Audience` key gives it, or null when it is not one name. */
export function parseAudience(raw: string): string | null {
    const name = raw.trim();
    return NAME_RE.test(name) ? name : null;
}

/** Why `parseAudience` refused `raw`, for the message. */
export function notAnAudience(raw: string): string {
    return `"${raw}" is not an audience: it takes one name, made of ${NAME_RULE}`;
}

export function sameAudience(a: string | null, b: string | null): boolean {
    return (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
}

export interface AudienceMarker {
    rule: 'only' | 'except';
    /** The names it lists, lowercased. */
    names: string[];
    /** What is wrong with the marker, or null. A marker with a problem hides its block. */
    problem: string | null;
}

/** Reads what follows the colons of a container, or null when it is not an audience marker. */
export function parseMarker(params: string): AudienceMarker | null {
    const m = /^[ \t\u00a0]*(only|except)(?![\p{L}\p{N}_])(.*)$/iu.exec(params);
    if (!m) return null;
    const names = m[2].split(',').map(n => n.trim()).filter(Boolean);
    const bad = names.find(n => !NAME_RE.test(n));
    const problem = !names.length ? 'names no audience'
        : bad !== undefined ? `names "${bad}", which is not an audience (${NAME_RULE}; a comma between two names)`
        : names.some(n => sameAudience(n, ALL_AUDIENCES)) ? `names "${ALL_AUDIENCES}", which is reserved for the export that shows every block`
        : null;
    return { rule: m[1].toLowerCase() as AudienceMarker['rule'], names: names.map(n => n.toLowerCase()), problem };
}

/** Whether a block is part of the export for `audience` (null: nobody chose one). */
export function isShown(marker: AudienceMarker, audience: string | null): boolean {
    if (audience !== null && sameAudience(audience, ALL_AUDIENCES)) return true;
    if (marker.problem) return false;
    if (audience === null) return marker.rule === 'except';
    return marker.names.includes(audience.toLowerCase()) === (marker.rule === 'only');
}

// ── Pairing the markers ───────────────────────────────────────────────────────

/** A container marker line, `:::` with or without something behind it. */
interface ColonLine { line: number; count: number; tail: string }

/** An audience block, by its lines in the text. */
interface AudienceBlock {
    marker: AudienceMarker;
    first: number;
    /** The closing marker's line, or the last line of what the block stands in. */
    last: number;
    closed: boolean;
}

/** The line may still end in the `\r` of a CRLF file: inside raw HTML it is read as it stands. */
const COLON_RE = /^(:{3,})(.*?)\r?$/;

/**
 * Makes every `:::` line a block of its own, whatever it says.
 *
 * For the parser that finds the markers (`parse` below). It has no container
 * rules, so what it returns for such a line is only where the line stands: at
 * the top level, in which list item, in which quote. Containers do not indent
 * their content, so leaving them out changes nothing about the rest.
 */
export function registerColonLines(md: MarkdownIt.MarkdownIt): void {
    md.block.ruler.before('fence', COLON_LINE, (state, startLine, _endLine, silent) => {
        const m = COLON_RE.exec(textOf(state, startLine));
        if (!m) return false;
        if (silent) return true;
        const token = state.push(COLON_LINE, '', 0);
        token.block = true;
        token.map = [startLine, startLine + 1];
        token.markup = m[1];
        token.info = m[2].trim();
        state.line = startLine + 1;
        return true;
    }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
}

const textOf = (state: StateBlock, line: number): string =>
    state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);

/** A raw HTML block that shows its text as it is written, so a marker in it is an example. */
const HTML_CODE_RE = /^[\s>]*<(?:pre|script|style|textarea)\b/i;

/**
 * The marker lines a token stands for. Raw HTML runs on to the next blank line,
 * so a `:::` directly under a `</div>` is in the HTML block as far as the parser
 * goes; to the author it closes the container.
 */
function colonLinesOf(token: Token, lines: string[]): ColonLine[] {
    if (!token.map) return [];
    if (token.type === COLON_LINE)
        return [{ line: token.map[0], count: token.markup.length, tail: token.info }];
    if (token.type !== 'html_block' || HTML_CODE_RE.test(lines[token.map[0]])) return [];
    const found: ColonLine[] = [];
    for (let line = token.map[0]; line < token.map[1]; line++) {
        const m = COLON_RE.exec(lines[line].replace(/^[\s>]*/, ''));
        if (m) found.push({ line, count: m[1].length, tail: m[2].trim() });
    }
    return found;
}

/**
 * Finds the audience blocks in `tokens` and where each one ends.
 *
 * markdown-it-container ends a container at the first `:::` that is long
 * enough. For a layout container that is a broken layout; here it would put the
 * rest of an internal block in the customer's document. So an audience block
 * ends only at a marker with exactly its own number of colons, when every
 * container opened inside it has been closed. Anything else leaves it open, and
 * it then runs to the end of what it stands in: a list item, a quote, the text.
 */
function audienceBlocks(tokens: Token[], lines: string[]): AudienceBlock[] {
    const blocks: AudienceBlock[] = [];
    interface Open { count: number; block: AudienceBlock | null }
    // One stack per list item, quote or other holder; the last is the innermost.
    const holders: Array<{ open: Open[]; end: number }> = [{ open: [], end: lines.length }];

    const leave = (open: Open[], end: number): void => {
        for (const { block } of open) if (block) { block.last = end - 1; blocks.push(block); }
    };
    for (const token of tokens) {
        if (token.nesting === 1) holders.push({ open: [], end: token.map?.[1] ?? holders[holders.length - 1].end });
        if (token.nesting === -1) { const holder = holders.pop()!; leave(holder.open, holder.end); }
        const { open } = holders[holders.length - 1];

        for (const { line, count, tail } of colonLinesOf(token, lines)) {
            if (tail) {
                const marker = parseMarker(tail);
                open.push({ count, block: marker && { marker, first: line, last: line, closed: false } });
                continue;
            }
            const innermost = open.length - 1;
            let at = innermost;
            // A layout container may be closed past a forgotten one inside it.
            while (at >= 0 && open[at].count !== count && !open[at].block) at--;
            if (at >= 0 && open[at].count === count && (at === innermost || !open[at].block)) {
                const [{ block }] = open.splice(at);
                if (block) { block.last = line; block.closed = true; blocks.push(block); }
            } else if (innermost >= 0 && !open[innermost].block && count > open[innermost].count) {
                open.pop();
            }
        }
    }
    leave(holders[0].open, holders[0].end);
    return blocks.sort((a, b) => a.first - b.first);
}

// ── The block rule ────────────────────────────────────────────────────────────

interface AudienceContainerOptions {
    /** The block tokens of a text, from a parser with `registerColonLines` and no containers. */
    parse: (src: string) => Token[];
    /** Whether a block is part of the export; one that is not produces no tokens. */
    shown: (marker: AudienceMarker) => boolean;
}

/**
 * The two containers as a block rule.
 *
 * The export has already taken them out of the text when the rendering parser
 * sees it (`AudienceFilter`), markers included. This is for a marker that only
 * comes into being after that, out of a variable's value: it hides its block
 * all the same.
 */
export function registerAudienceContainers(md: MarkdownIt.MarkdownIt, options: AudienceContainerOptions): void {
    // Per parse, since every audience block of a text asks about the same text.
    const known = new WeakMap<object, Map<string, Map<number, AudienceBlock>>>();
    const blocksOf = (src: string, env: object): Map<number, AudienceBlock> => {
        let texts = known.get(env);
        if (!texts) known.set(env, texts = new Map());
        let blocks = texts.get(src);
        if (!blocks) texts.set(src, blocks = new Map(audienceBlocks(options.parse(src), src.split('\n')).map(b => [b.first, b])));
        return blocks;
    };

    md.block.ruler.before('fence', 'container_audience', (state, startLine, endLine, silent) => {
        const m = COLON_RE.exec(textOf(state, startLine));
        const marker = m && parseMarker(m[2]);
        if (!marker) return false;
        if (silent) return true;

        const block = blocksOf(state.src, state.env as object).get(startLine);
        const closed = !!block?.closed && block.last < endLine;
        const end = closed ? block.last : endLine;
        if (options.shown(marker)) {
            const oldLineMax = state.lineMax;
            state.lineMax = end;
            state.md.block.tokenize(state, startLine + 1, end);
            state.lineMax = oldLineMax;
        }
        state.line = end + (closed ? 1 : 0);
        return true;
    }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
}

// ── The text filter ───────────────────────────────────────────────────────────

/** Lines taken out of the text, first to last. */
interface Cut {
    first: number;
    last: number;
    /** What stands in front of the first line's marker: indentation, `> `, or a list marker. */
    prefix: string;
    /** The cut is one whole list item, bullet included. */
    item?: boolean;
    /** The cut is inside raw HTML, where a separator would be more HTML. */
    raw?: boolean;
}

/** A list item or block quote, by the lines it covers. */
interface Holder { first: number; end: number; item: boolean }

/** Empty, or nothing but block quote markers. */
const isBlank = (line: string): boolean => /^[\s>]*$/.test(line);

const markerPrefix = (line: string): string => line.slice(0, Math.max(0, line.indexOf(':::')));

/** A line that says `::: only` or `::: except`, whatever it stands in. */
const MARKER_LINE_RE = /^[\s>]*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(:{3,}[ \t\u00a0]*(?:only|except)(?![\p{L}\p{N}_]).*?)\s*$/iu;

/**
 * Whether a text has a line that reads as an audience marker.
 *
 * For what is put into the document after the filter ran (a variable's value):
 * a marker that arrives then is found by nothing that filters.
 */
export function hasMarkerLine(text: string): boolean {
    return text.split(/\r?\n/).some(line => MARKER_LINE_RE.test(line));
}

export interface AudienceFilterOptions {
    /**
     * The block tokens of a text, from a parser with `registerColonLines` and no
     * containers, with `map`s that count its lines as `split('\n')` does.
     */
    parse: (body: string) => Token[];
    /** Raise no warning, for a text whose problems are not this document's. */
    silent?: boolean;
}

/**
 * Takes the blocks an audience may not see out of Markdown text.
 *
 * One instance serves one export: it filters the document and every Markdown
 * file it includes, and `report` then says once, for all of them, that no
 * audience was chosen.
 */
export class AudienceFilter {
    private readonly named = new Map<string, string>();
    private hiddenOnly = 0;
    private hidden = 0;
    private blocks = 0;

    constructor(private readonly audience: string | null, private readonly options: AudienceFilterOptions) {}

    /** How many blocks this filter has taken out so far. */
    get leftOut(): number { return this.hidden; }

    /**
     * `body` without the blocks this audience may not see, and without the
     * markers of the ones it may.
     *
     * @param where The file the text came from, for the warnings.
     * @param how.range Keep only these lines (1-indexed, inclusive) of the
     *              result. They are counted in `body`, and the filter still
     *              reads all of it: an excerpt that starts inside a block has no
     *              marker of its own to say so.
     * @param how.separator What keeps two blocks apart where one was taken out.
     *              `''` is a plain blank line, for a text that is compared
     *              before it is rendered.
     */
    apply(
        body: string,
        where: string,
        { range = null, separator = AUDIENCE_SEPARATOR }: { range?: { from: number; to: number } | null; separator?: string } = {},
    ): string {
        const lines = body.split('\n');
        const kept: Array<string | null> = /:{3}[ \t\u00a0]*(?:only|except)/i.test(body) ? this.cut(body, lines, where, separator) : lines;
        return (range ? kept.slice(range.from - 1, range.to) : kept).filter(l => l !== null).join('\n');
    }

    /** Logs what the export left out, and warns when nobody said who it is for. */
    report(): void {
        if (!this.blocks || this.options.silent) return;
        const names = [...this.named.values()].sort().join(', ') || 'none';
        if (this.audience === null) {
            log('WARNING: No audience chosen (--audience, or Audience in the frontmatter): '
                + `${this.hiddenOnly} "only" block${this.hiddenOnly === 1 ? ' is' : 's are'} left out. Audiences named: ${names}`);
            return;
        }
        log(`Audience "${this.audience}": ${this.hidden} of ${this.blocks} audience blocks left out`);
        // A Note and no warning: `customer-a` in a document that only names
        // `customer-b` is as ordinary as a misspelt name.
        if (!sameAudience(this.audience, ALL_AUDIENCES) && !this.named.has(this.audience.toLowerCase()))
            log(`Note: no block names the audience "${this.audience}". Audiences named: ${names}`);
    }

    private warn(message: string): void {
        if (!this.options.silent) log(`WARNING: ${message}`);
    }

    /** Counts a block, and warns about a marker that does not say what its author meant. */
    private note(marker: AudienceMarker, closed: boolean, shown: boolean, text: string, where: string): void {
        this.blocks++;
        if (!shown) this.hidden++;
        if (!shown && marker.rule === 'only') this.hiddenOnly++;
        if (marker.problem) {
            this.warn(`"${text}" in ${where} ${marker.problem}${shown ? '' : '; its block is left out'}`);
        } else {
            for (const name of marker.names) if (!this.named.has(name)) this.named.set(name, name);
        }
        if (!closed) this.warn(`"${text}" in ${where} is never closed; it runs to the end of what it stands in`);
    }

    /** One entry per line of the body: the line, its replacement, or null when it is gone. */
    private cut(body: string, lines: string[], where: string, separator: string): Array<string | null> {
        const tokens = this.options.parse(body);
        const cuts: Cut[] = [];
        const gone = new Array<boolean>(lines.length).fill(false);   // content that must not be seen
        const code = new Array<boolean>(lines.length).fill(false);
        const raw  = new Array<boolean>(lines.length).fill(false);
        const markers = new Set<number>();                           // of the blocks that stay
        const holders: Holder[] = [];
        /** The items of each ordered list, and the number it starts at. */
        const numbered: Array<{ start: number; items: Holder[] }> = [];
        const lists: Array<Holder[]> = [];

        for (const token of tokens) {
            if (token.type === 'ordered_list_open' || token.type === 'bullet_list_open') {
                const items: Holder[] = [];
                lists.push(items);
                if (token.type === 'ordered_list_open')
                    numbered.push({ start: Number(token.attrGet('start') ?? 1), items });
            } else if (token.type === 'ordered_list_close' || token.type === 'bullet_list_close') {
                lists.pop();
            }
            if (!token.map) continue;
            const [first, end] = token.map;
            if (token.type === 'list_item_open' || token.type === 'blockquote_open') {
                const holder = { first, end, item: token.type === 'list_item_open' };
                holders.push(holder);
                if (holder.item) lists.at(-1)?.push(holder);
            } else if (token.type === 'fence' || token.type === 'code_block') {
                code.fill(true, first, end);
            } else if (token.type === 'html_block') {
                (HTML_CODE_RE.test(lines[first]) ? code : raw).fill(true, first, end);
            }
        }

        for (const { marker, first, last, closed } of audienceBlocks(tokens, lines)) {
            if (gone[first]) continue;       // nothing inside a hidden block is looked at, not even for a warning
            const shown = isShown(marker, this.audience);
            const prefix = markerPrefix(lines[first]);
            this.note(marker, closed, shown, lines[first].slice(prefix.length).trim(), where);
            if (shown) {
                cuts.push({ first, last: first, prefix, raw: raw[first] });
                if (closed) cuts.push({ first: last, last, prefix: markerPrefix(lines[last]), raw: raw[last] });
                markers.add(first).add(closed ? last : first);
            } else {
                cuts.push({ first, last, prefix, raw: raw[first] });
                gone.fill(true, first, last + 1);
            }
        }

        // A list item or quote that held only hidden blocks goes with them: an
        // empty bullet would show that something was there.
        const emptied: Cut[] = [];
        holders.forEach((holder, index) => {
            let last = holder.end - 1;
            while (last > holder.first && isBlank(lines[last])) last--;
            if (emptied.some(e => holder.first >= e.first && last <= e.last)) return;
            const covered = lines.slice(holder.first, last + 1).map((_, k) => holder.first + k);
            if (!covered.some(l => gone[l])
                || !covered.every((l, k) => gone[l] || markers.has(l) || (k > 0 && isBlank(lines[l])))) return;
            // What stands in front of the holder's own marker: the bullets of
            // the items around it that begin on the same line, and stay.
            let prefix = markerPrefix(lines[holder.first]);
            for (const inner of holders.slice(index))
                if (inner.first === holder.first) prefix = prefix.replace(/(?:>|[-*+]|\d{1,9}[.)])\s*$/, '');
            emptied.push({ first: holder.first, last, prefix, item: holder.item });
        });
        const all: Cut[] = [
            ...emptied,
            ...cuts.filter(c => !emptied.some(e => c.first >= e.first && c.last <= e.last)),
        ].sort((a, b) => a.first - b.first);

        this.warnAboutStrays(lines, all, code, where);
        const out = this.replace(lines, all, separator, new Set(holders.filter(h => h.item).map(h => h.first)));

        // An ordered list that lost its first item still starts where it did.
        for (const { start, items } of numbered) {
            const left = items.filter(item => !emptied.some(e => e.item && item.first >= e.first && item.first <= e.last && isBlank(e.prefix)));
            if (!left.length || left[0] === items[0]) continue;
            const line = left[0].first;
            out[line] = out[line]?.replace(/^([\s>]*)(\d{1,9})(?=[.)])/, (whole: string, lead: string, digits: string) =>
                digits.length - `${start}`.length > 3 ? whole : `${lead}${`${start}`.padStart(digits.length)}`) ?? null;
        }
        return out;
    }

    /** Drops the cut lines, leaving a separator only where two blocks would run together. */
    private replace(lines: string[], cuts: Cut[], separator: string, itemStarts: ReadonlySet<number>): Array<string | null> {
        const out: Array<string | null> = [...lines];
        const isCut = new Array<boolean>(lines.length).fill(false);
        for (const { first, last } of cuts) { out.fill(null, first, last + 1); isCut.fill(true, first, last + 1); }

        for (const { first, last, prefix, item, raw } of cuts) {
            const separated = prefix + separator;
            if (raw) continue;
            // The marker shares its line with a bullet that stays.
            if (!isBlank(prefix)) { out[first] = separated; continue; }
            const next = last + 1;
            if (next >= lines.length || isCut[next] || isBlank(lines[next])) continue;
            if (item && itemStarts.has(next)) continue;                // the next bullet separates by itself
            let before = first - 1;
            while (before >= 0 && out[before] === null) before--;
            if (before >= 0 && !isBlank(out[before]!)) out[first] = separated;
        }
        return out;
    }

    /**
     * A marker the parser did not take for one: in a formula, or indented so far
     * that it continues the paragraph above it. Its content is in the output for
     * every audience, and nothing in the page would say so.
     */
    private warnAboutStrays(lines: string[], cuts: Cut[], code: boolean[], where: string): void {
        const cut = new Array<boolean>(lines.length).fill(false);
        for (const { first, last } of cuts) cut.fill(true, first, last + 1);
        lines.forEach((line, i) => {
            const m = cut[i] || code[i] ? null : MARKER_LINE_RE.exec(line);
            if (m) this.warn(`"${m[1]}" in ${where} is not read as a block where it stands, so its content is shown to every audience`);
        });
    }
}

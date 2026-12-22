import * as fs from 'fs';
import * as path from 'path';
import frontMatter from 'front-matter';
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import attrs from 'markdown-it-attrs';
import katex from '@traptitech/markdown-it-katex';
import container from 'markdown-it-container';
import footnote from 'markdown-it-footnote';
import abbr from 'markdown-it-abbr';
import mark from 'markdown-it-mark';
import sub from 'markdown-it-sub';
import sup from 'markdown-it-sup';
import deflist from 'markdown-it-deflist';
import ins from 'markdown-it-ins';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const taskLists = require('markdown-it-task-lists') as (md: MarkdownIt.MarkdownIt) => void;
import hljs from 'highlight.js';
import { log } from './logger';
import { mermaidPlaceholder } from './mermaid';
import { graphvizPlaceholder } from './graphviz';
import { infographicPlaceholder } from './infographic';
import { attrOf, setAttr, tagPattern } from './attributes';
import { escHtml, extractFrontmatter, resolveRevision } from './frontmatter';
import type { FrontmatterData, IncludedDocument } from './types';
import { documentLabels } from './labels';
import { BINARY_WORKBOOK_EXTENSIONS, TABLE_EXTENSIONS, WORKBOOK_EXTENSIONS, sliceDataLines, sniffDelimiter,
         tableFromDelimited, tableFromRecords } from './data-includes';
import { WorkbookError, readWorkbookTable } from './workbook';
import { extractRegion } from './regions';
import { APPROVALS_DIRECTIVE, APPROVALS_OPEN, APPROVALS_CLOSE, REGISTER_OPEN, REGISTER_CLOSE,
         approvalWarnings, buildApprovalsBlock, buildRegisterBlock, describeIncludedDocument } from './front-blocks';
import { AudienceFilter, hasMarkerLine, isShown, registerAudienceContainers, registerColonLines, stripAudienceSeparators,
         type AudienceFilterOptions } from './audience';
import type { TocHeading } from './html';
import {
    containerConfig,
    mkdocsAdmonitions,
    registerAdmonitionRenderers,
} from './admonitions';
import {
    splitLangSpec,
    splitCopyFlagFromLang,
    copyFlagAttr,
    extractHighlightLines,
    wrapCodeLines,
    registerLayoutContainers,
    registerRedlineMarks,
    applyVariables,
} from './markdown-extras';
import { registerCodeTitles } from './code-titles';
import { registerStepsLayout } from './steps';
import { registerQrFence } from './qr';
import { lowerReviewMarks, registerReviewMarks, restoreReviewMarks, reviewMarkWarnings, stripReviewMarks,
         type ReviewTally } from './review-marks';
import { SourceLines } from './source-lines';

// ── CJS/ESM dual-module compatibility ────────────────────────────────────────
// Some packages (markdown-it-anchor, markdown-it-attrs, …) ship both CJS and
// ESM builds.  When bundled by the TypeScript compiler the default export may
// land on `.default` instead of the module root.  This helper normalises both.
// Same regex markdown-it's own `replacements` core rule uses to short-circuit
// blocks that contain none of these sequences (dashes, ellipsis, `+-`, etc.).
const RARE_TYPOGRAPHIC_RE = /\+-|\.\.|\?\?\?\?|!!!!|,,|--/;

/**
 * Reimplementation of markdown-it's built-in `replacements` core rule, minus
 * the `(c)`/`(r)`/`(tm)` → ©/®/™ half. Swapped in via `md.core.ruler.at()`
 * when `Trademark Symbols` frontmatter isn't opted in, so dashes/ellipsis
 * typography and smart quotes keep working but "(R)" written as a literal
 * parenthetical (e.g. a revision marker, not a trademark) survives untouched.
 */
function replaceRareTypography(state: MarkdownIt.StateCore): void {
    if (!state.md.options.typographer) return;

    for (let blkIdx = state.tokens.length - 1; blkIdx >= 0; blkIdx--) {
        const token = state.tokens[blkIdx];
        if (token.type !== 'inline' || !token.children) continue;
        if (!RARE_TYPOGRAPHIC_RE.test(token.content)) continue;

        let insideAutolink = 0;
        for (let i = token.children.length - 1; i >= 0; i--) {
            const child = token.children[i];
            if (child.type === 'text' && !insideAutolink && RARE_TYPOGRAPHIC_RE.test(child.content)) {
                child.content = child.content
                    .replace(/\+-/g, '±')
                    .replace(/\.{2,}/g, '…').replace(/([?!])…/g, '$1..')
                    .replace(/([?!]){4,}/g, '$1$1$1').replace(/,{2,}/g, ',')
                    .replace(/(^|[^-])---(?=[^-]|$)/mg, '$1—')
                    .replace(/(^|\s)--(?=\s|$)/mg, '$1–')
                    .replace(/(^|[^-\s])--(?=[^-\s]|$)/mg, '$1–');
            }
            if (child.type === 'link_open' && child.info === 'auto') insideAutolink--;
            if (child.type === 'link_close' && child.info === 'auto') insideAutolink++;
        }
    }
}

function compat<T>(m: T & { default?: T }): T {
    return m.default ?? m;
}

// ── Markdown include helpers ──────────────────────────────────────────────────

/**
 * Appends ` (Rev. X)` to the first Markdown heading in `body`, inserting it
 * before any trailing inline annotations such as `{.class}` or
 * `<!-- omit from toc -->` so those keep working correctly.
 */
function appendRevisionToFirstHeading(body: string, revision: string): string {
    return body.replace(
        /^(#{1,6} )(.*?)(\s*(?:(?:\{[^}]*\}|<!--[^>]*-->)\s*)*)$/m,
        (_, hashes, text, trailing) => `${hashes}${text} (Rev. ${revision})${trailing}`,
    );
}

// ── Markdown include resolution ───────────────────────────────────────────────

/**
 * Removes the first TOC block found in a markdown body — a contiguous list
 * where every item with a link uses a hash anchor (#section). Also removes an
 * immediately preceding heading (e.g. "## Table of Contents") if present.
 *
 * Used to strip the TOC from included files before merging them into the
 * main document, since the main TOC is rebuilt from all headings after render.
 */
export function stripMarkdownToc(body: string): string {
    const lines = body.split('\n');
    const toc = typedToc(lines);
    if (!toc) return body;

    // Also remove an optional preceding heading (skip back over blank lines)
    let removeFrom = toc.from;
    for (let k = toc.from - 1; k >= Math.max(0, toc.from - 3); k--) {
        if (lines[k].trim() === '') continue;
        if (/^#{1,6}\s/.test(lines[k])) removeFrom = k;
        break;
    }

    lines.splice(removeFrom, toc.to - removeFrom);
    log(`Stripped TOC from included file (${toc.to - removeFrom} lines removed)`);
    return lines.join('\n');
}

/**
 * The lines of the first table of contents typed into a Markdown text: a
 * contiguous list where every item with a link uses a hash anchor.
 */
function typedToc(lines: string[]): { from: number; to: number } | null {
    for (let i = 0; i < lines.length; i++) {
        if (!/^[ \t]*[-*+] /.test(lines[i])) continue;
        if (!/\[.*?\]\(#/.test(lines[i])) continue;

        // Collect all consecutive list lines starting here
        let j = i;
        while (j < lines.length && /^[ \t]*[-*+] /.test(lines[j])) j++;

        const linkLines = lines.slice(i, j).filter(l => /\[.*?\]\(/.test(l));
        const allHashAnchors = linkLines.length >= 2 && linkLines.every(l => /\[.*?\]\(#/.test(l))
            // Numbered references (`[](#fig-a){.ref}`) are content, not a TOC.
            && !linkLines.some(l => /\]\([^)]*\)\{[^}]*\.ref(?![\w-])/.test(l));
        if (allHashAnchors) return { from: i, to: j };
    }
    return null;
}

/** A source that already says where it is: a URL, a data URI, or an absolute path. */
const ANCHORED_SRC_RE = /^(?:https?:|data:|\/|[a-z]:[\\/])/i;

/**
 * Rewrites relative image paths to absolute paths anchored at `fromDir`, in
 * both spellings an image has: markdown `![alt](rel/path.png)` and a
 * hand-written `<img src="rel/path.png">`. Leaves URLs and already-absolute
 * paths alone. Applied to included content so that image paths survive being
 * transplanted into a document in a different directory.
 *
 * Only outside fenced code blocks. An included file that *shows* image syntax
 * in a code sample used to have that sample rewritten too, so the exported
 * document printed the author's own absolute path — `/Users/<name>/…` — in the
 * middle of an example. That is a wrong example and a leaked local path at once.
 *
 * And the `<img>` form because `html: true` is on: a sized or captioned image is
 * routinely written as a tag, and one in an included file kept its relative
 * `src`, resolved against the wrong directory, and was reported missing.
 */
export function rewriteRelativeImagePaths(body: string, fromDir: string): string {
    // Nothing to rewrite, so no reason to ask where the fences are. This runs
    // once per include level over everything below it.
    if (!/!\[|<img/i.test(body)) return body;
    return outsideFences(body, text => text
        .replace(
            /!\[([^\]]*)\]\(([^)]+)\)/g,
            (_match, alt: string, spec: string) => {
                const titleMatch = spec.match(/^(.+?)\s+["']([^"']*)["']$/);
                const rawSrc = (titleMatch ? titleMatch[1] : spec).trim();
                const title  = titleMatch ? ` "${titleMatch[2]}"` : '';

                // `<…>` is the destination's own delimiter, not part of the path.
                const src = rawSrc.replace(/^<(.*)>$/, '$1');
                if (ANCHORED_SRC_RE.test(src)) return _match;

                // Wrap in angle brackets so spaces and special chars in the absolute
                // path don't break the markdown image link parser.
                return `![${alt}](<${path.resolve(fromDir, src)}>${title})`;
            },
        )
        .replace(tagPattern('img'), tag => {
            const src = attrOf(tag, 'src');
            if (!src || ANCHORED_SRC_RE.test(src)) return tag;
            // Not a path at all: a template placeholder, left for whatever fills it.
            if (src.includes('${') || src.includes("'+")) return tag;

            let decoded: string;
            try { decoded = decodeURIComponent(src); } catch { decoded = src; }
            // Encoded on the way back in, because `inlineImages` decodes a `src`
            // before resolving it and a literal `%` in a directory name would
            // otherwise not survive the round trip.
            return setAttr(tag, 'src', encodeURI(path.resolve(fromDir, decoded)));
        }));
}

/**
 * How deep `[!include]` may nest.
 *
 * The cycle guard alone does not bound the work. `visited` is copied per branch
 * on purpose, so a diamond — two files that both include a third — expands both
 * legitimately rather than dropping one as "already seen". The cost is that a
 * file including two children which each include two grandchildren doubles per
 * level, so a deep chain assembled by accident (or a document generated by a
 * script) can expand exponentially with no cycle anywhere in it. A depth cap is
 * what makes that terminate. Sixteen is far past any real document: the deepest
 * thing anyone hand-writes is a book including parts including chapters.
 */
const MAX_INCLUDE_DEPTH = 16;

/**
 * Applies `transform` to every part of `body` that lies outside a fenced code
 * block, and passes the fenced parts through untouched.
 *
 * Two things decide what a fence is, in this order:
 *
 * 1. The Markdown parser. A fence nested in a list item, an admonition or a
 *    block quote is a fence wherever its container puts it: four columns in
 *    under `10. `, on the marker line as `` - ``` ``, ended by the end of its
 *    list item with no closing line at all. Only the block parser knows that,
 *    so it is asked (`fenceLines`). A line scan was the only check until
 *    1.8.1 and saw none of these: a directive in such a fence was expanded,
 *    and a fence opened on a marker line left the scan thinking its closer
 *    opened a new one, which switched off every directive after it.
 * 2. A line scan, for the lines the parser did not claim. It is the rule this
 *    function always had: a fence opens on a line indented at most three
 *    spaces with three or more backticks or tildes, and closes on a line of
 *    the same character, at least as long, with nothing after it but
 *    whitespace; unclosed, it runs to the end of the text or to the parser's
 *    next fence. It is kept because it also covers what the parser does not
 *    call a fence, such as one written inside an HTML block with no blank
 *    line, which this function has always left alone.
 *
 * Indented code (four columns, no fence) is not covered by either, as before.
 * Neither is a file whose only line ending is a lone `\r`: this function sees
 * it as one line, as it always did.
 *
 * Segments are cut at line boundaries, so `^`/`$` with the `m` flag keep
 * meaning "start/end of a line" inside `transform`.
 *
 * This exists because `[!include]` was expanded everywhere, including inside a
 * code block that only *shows* the syntax: a README documenting the feature got
 * the referenced file spliced into its example.
 */
export function outsideFences(body: string, transform: (text: string) => string): string {
    const lines = body.split('\n');
    const parsed = fenceLines(body, lines.length);
    const out: string[] = [];
    let plain: string[] = [];
    let fence: { char: string; len: number } | null = null;

    const flushPlain = (): void => {
        if (plain.length) out.push(transform(plain.join('\n')));
        plain = [];
    };

    lines.forEach((line, i) => {
        // The parser's fence, passed through. The scan below does not look at
        // these lines, so a marker it would misread cannot change its state.
        // Whatever the scan had open ends here: it opened on a marker inside
        // something the parser does not call a fence (an HTML block, a
        // comment, a formula), and a real fence cannot start inside that. The
        // scan used to be closed by this fence's own closing line, which it no
        // longer sees; left open, it switched off every directive below.
        if (parsed[i]) {
            flushPlain();
            out.push(line);
            fence = null;
            return;
        }
        if (fence) {
            out.push(line);
            // `\r` too: a CRLF file split on `\n` keeps it, and a fence that
            // never closed would silently disable every include after it.
            const close = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line);
            if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
            return;
        }
        const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        // A backtick fence's info string may not contain a backtick (CommonMark 4.5).
        if (open && !(open[1][0] === '`' && line.slice(open[0].length).includes('`'))) {
            flushPlain();
            out.push(line);
            fence = { char: open[1][0], len: open[1].length };
            return;
        }
        plain.push(line);
    });
    flushPlain();
    return out.join('\n');
}

/**
 * The block parser `fenceLines` asks, built once.
 *
 * It carries every block rule of the rendering parser (`buildRenderingParser`),
 * in the same order: block math, footnote and abbreviation definitions,
 * definition lists, both admonition spellings and the layout containers. Any of
 * them can decide whether the lines that follow are a fence: an abbreviation
 * definition ends a paragraph, so what comes after it indented is code and not
 * a lazy continuation. A block rule added to the rendering parser belongs here
 * too, and a test compares the two lists (`parserBlockRules`). Inline and core
 * plugins (anchors, attributes, alerts, typography) cannot move a fence and are
 * left out, which also keeps this synchronous: `alerts` is an ESM import.
 */
let structureParser: MarkdownIt.MarkdownIt | null = null;

function blockStructureParser(): MarkdownIt.MarkdownIt {
    if (structureParser) return structureParser;
    const md = parserWithoutContainers();
    registerAudienceContainers(md, { parse: markerTokens, shown: () => true });
    registerLayoutContainers(md);
    for (const t of CONTAINER_TYPES) md.use(container, t, containerConfig(t));
    structureParser = md;
    return md;
}

/** The block rules of `blockStructureParser` that are not `:::` containers. */
function parserWithoutContainers(): MarkdownIt.MarkdownIt {
    return new MarkdownIt({ html: true })
        .use(compat(katex), {})
        .use(compat(footnote))
        .use(compat(abbr))
        .use(compat(deflist))
        .use(mkdocsAdmonitions);
}

let markerParser: MarkdownIt.MarkdownIt | null = null;

/** The block tokens audience.ts finds its markers in: every `:::` line a block, no container known. */
function markerTokens(body: string): ReturnType<MarkdownIt.MarkdownIt['parse']> {
    if (!markerParser) registerColonLines(markerParser = parserWithoutContainers());
    return blockTokens(body, markerParser);
}

/**
 * The filter that takes an audience's hidden blocks out of a Markdown text
 * (audience.ts), reading it with this module's block plugins.
 */
export function audienceFilter(
    audience: string | null,
    options: Omit<AudienceFilterOptions, 'parse'> = {},
): AudienceFilter {
    return new AudienceFilter(audience, { ...options, parse: markerTokens });
}

/**
 * The block tokens of `body`. Only the block rules run, so no inline rule,
 * highlighter or renderer is involved. The line numbers must be those of
 * `split('\n')`, so a CRLF loses its `\r` and a lone `\r`, which markdown-it
 * would turn into a line break, becomes a space.
 */
function blockTokens(body: string, md: MarkdownIt.MarkdownIt): ReturnType<MarkdownIt.MarkdownIt['parse']> {
    const tokens: ReturnType<MarkdownIt.MarkdownIt['parse']> = [];
    md.block.parse(body.replace(/\r\n/g, '\n').replace(/\r/g, ' '), md, {}, tokens);
    return tokens;
}

/**
 * The block rules of the two parsers, by name and in the order they run. For
 * the test that keeps them the same: they are two hand-written plugin lists,
 * and the first version of the second one had already lost a rule.
 */
export async function parserBlockRules(): Promise<{ rendering: string[]; structure: string[] }> {
    // markdown-it keeps the names only on its internal rule list.
    type Ruler = { __rules__: Array<{ name: string; enabled: boolean }> };
    const names = (md: MarkdownIt.MarkdownIt): string[] =>
        (md.block.ruler as unknown as Ruler).__rules__.filter(r => r.enabled).map(r => r.name);
    return { rendering: names(await buildRenderingParser(false)), structure: names(blockStructureParser()) };
}

/**
 * Which lines of `body` belong to a fenced code block, as the block parser sees
 * it: the opening line, the code, and the closing line when there is one.
 *
 * A file that ends its lines with a lone `\r` is one line to `outsideFences`,
 * and no fence in it is found (see `blockTokens`).
 */
function fenceLines(body: string, lineCount: number): boolean[] {
    const inFence = new Array<boolean>(lineCount).fill(false);
    // No fence without three of one marker: most included fragments stop here.
    if (!/`{3}|~{3}/.test(body)) return inFence;

    for (const token of blockTokens(body, blockStructureParser())) {
        if (token.type !== 'fence' || !token.map) continue;
        for (let i = token.map[0]; i < token.map[1] && i < lineCount; i++) inFence[i] = true;
    }
    return inFence;
}

// Two shapes: a workbook with a sheet reference, and any other file with a line
// range or a region. A sheet or region name runs to the end of the directive, so
// it may hold a parenthesis or a quote (`BOM (2)` is what Excel calls a copied
// sheet); a name the file does not have is reported, never passed over.
const INCLUDE_RE = new RegExp(
    String.raw`^[ \t]*\[!include\]\((?:`
    + String.raw`([^)#"']+?\.xls[bmx]?)(?:#([^\r\n]*?))?`
    + String.raw`|([^)#"']+?)(?:(#L\d+(?:-L?\d+)?)|#region=([^\r\n]*?))?`
    + String.raw`)(?:[ \t]+["']([^"']*)["'])?\)[ \t]*$`, 'gim');
/** `lowerReviewMarks` with this module's parser. What `outsideFences` leaves alone holds no marks either. */
function lowerMarks(body: string, tally: ReviewTally): string {
    return lowerReviewMarks(body, tally, text => ({
        tokens: blockTokens(text, blockStructureParser()),
        fenced: outsideFences(text, plain => plain.replace(/[^\n]/g, '')).split('\n').map(line => line !== ''),
    }));
}

/**
 * A document's source as an export for `audience` may hand it on: without the
 * blocks that audience may not see. When nothing is left out it is the source
 * unchanged, markers included, so the file can be exported again for another
 * audience. The frontmatter is never filtered.
 *
 * This is what `Attach Source` embeds: a PDF for a customer must not carry, as
 * an attachment, the text its pages leave out.
 */
export function sourceForAudience(source: string, audience: string | null, where: string, toc: TocHeading[] = []): string {
    const { body } = frontMatter(source);
    // The body is the tail of the file; were it ever not, the whole text is filtered.
    const head = source.endsWith(body) ? source.slice(0, source.length - body.length) : null;
    const filter = audienceFilter(audience, { silent: true });
    const visible = filter.apply(head === null ? source : body, where, { separator: '' });
    return filter.leftOut === 0 ? source : (head ?? '') + retypeToc(visible, toc);
}

/**
 * A text with its typed table of contents written anew from `toc`, the
 * headings this export lists.
 *
 * A table of contents typed into the source (an editor keeps one up to date)
 * names every heading of the file, the ones in a block this audience may not
 * see included. The pages never show that list, the export builds its own; the
 * attached source would. So what is attached lists what the pages list.
 */
function retypeToc(text: string, toc: TocHeading[]): string {
    const eol   = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    const typed = typedToc(lines);
    if (!typed) return text;
    const top    = Math.min(...toc.map(h => h.level));
    const marker = /^[ \t]*([-*+]) /.exec(lines[typed.from])![1];
    const items  = toc
        // An id is written between brackets: one that could close them is left out.
        .filter(h => /^[^\s()<>]+$/.test(h.id))
        .map(h => `${'  '.repeat(h.level - top)}${marker} [${h.text.replace(/[\\[\]]/g, '\\$&')}](#${h.id})`);
    lines.splice(typed.from, typed.to - typed.from, ...items);
    return lines.join(eol);
}

/**
 * How many review marks an export of this document would find, the documents
 * it includes counted in. Reads them; renders nothing.
 */
export function countReviewMarks(mdFile: string, source: string, audience: string | null = null): number {
    const review: ReviewTally = { marks: 0 };
    // As an export sees it: a mark in a block this audience may not see is not counted.
    const filter = audienceFilter(audience, { silent: true });
    const body = filter.apply(frontMatter(source).body, path.basename(mdFile));
    resolveIncludes(lowerMarks(body, review), path.dirname(mdFile), new Set(), 0, undefined, undefined, review, filter);
    return review.marks;
}

/**
 * Replaces `[!include](path/to/file.md)` directives with the content of the
 * referenced file (frontmatter stripped). Recurses into included files and
 * guards against circular references.
 *
 * Relative image paths in included content are rewritten to absolute paths so
 * that they resolve correctly when the merged document is rendered from its own
 * directory.
 *
 * The directive must appear on its own line, outside any fenced code block.
 * Paths are resolved relative to the directory of the file that contains the
 * directive. A target that is missing or is not a regular file (a directory)
 * is left as written, with a warning.
 *
 * A markdown link title overrides the syntax-highlighting language, for files
 * whose extension does not identify their content — `Main.config` is really
 * XML, `.rc` might be INI:
 *
 *     [!include](Main.config "xml")
 *     [!include](Main.config#L5-L40 "xml")
 *
 * `#region=<name>` takes the lines between `#region <name>` and its
 * `#endregion` instead of a line range, wherever a line range works
 * (`regions.ts`).
 *
 * Because an explicit language only makes sense for a code block, giving one
 * also FORCES code-block treatment — which is how a `.md` file can be quoted
 * as source rather than spliced in as markdown.
 *
 * @param deps Optional accumulator for every file actually read. `--watch` uses
 *             it to watch the documents an export depends on, not just the one
 *             it was pointed at.
 * @param documents Optional accumulator for the documents this body includes
 *             whole, in reading order, for the `Document Register`. It is not
 *             handed down: a document an included document includes is part of
 *             that document, not a second entry in the binder.
 * @param review Optional count of review marks. Given one, the marks of every
 *             included Markdown file are lowered as it is read, before anything
 *             else looks at its text; `body` itself is the caller's to lower.
 * @param audience Takes the blocks the export's audience may not see out of
 *             each included Markdown file, before anything else reads it. The
 *             caller has already done so for `body`.
 */
export function resolveIncludes(
    body: string,
    baseDir: string,
    visited = new Set<string>(),
    depth = 0,
    deps?: Set<string>,
    documents?: IncludedDocument[],
    review?: ReviewTally,
    audience?: AudienceFilter,
): string {
    if (depth >= MAX_INCLUDE_DEPTH) {
        log(`WARNING: Include nesting deeper than ${MAX_INCLUDE_DEPTH} levels — not expanding further`);
        return body;
    }
    if (!/\[!include\]/i.test(body)) return body;
    return outsideFences(body, text => text.replace(
        INCLUDE_RE,
        (_match, workbook: string | undefined, reference: string | undefined, filePath: string | undefined,
            fragment: string | undefined, region: string | undefined, langOverride: string | undefined) => {
            const absPath = path.resolve(baseDir, (workbook ?? filePath!).trim());
            const range   = parseLineRange(fragment);
            const lang    = langOverride?.trim() || null;

            if (fragment && !range) {
                log(`WARNING: Malformed line range "${fragment}", including whole file: ${absPath}`);
            }
            let isFile = false;
            try { isFile = fs.statSync(absPath).isFile(); } catch { /* missing or unreadable */ }
            if (!isFile) {
                log(fs.existsSync(absPath)
                    ? `WARNING: Include target is not a file, skipping: ${absPath}`
                    : `WARNING: Include file not found, skipping: ${absPath}`);
                return _match;
            }

            // Only markdown is spliced as markdown (and so can recurse and
            // circularly reference). Any other extension — or an explicit
            // language override — is quoted as a fenced code block, which is
            // inert and so needs no cycle guard.
            deps?.add(absPath);

            const ext = path.extname(absPath).toLowerCase();

            if (WORKBOOK_EXTENSIONS.has(ext) || BINARY_WORKBOOK_EXTENSIONS.has(ext)) {
                return includeAsWorkbook(absPath, reference, lang) ?? _match;
            }

            // A data file is rendered as the table it is. A language title still
            // quotes it as source: `[!include](parts.csv "csv")`.
            if (!lang && ext in TABLE_EXTENSIONS) {
                return includeAsTable(absPath, range, TABLE_EXTENSIONS[ext]!, region) ?? _match;
            }

            if (lang || ext !== '.md') {
                return includeAsCodeBlock(absPath, range, lang, region) ?? _match;
            }

            if (visited.has(absPath)) {
                log(`WARNING: Circular include detected, skipping: ${absPath}`);
                return '';
            }
            const raw = fs.readFileSync(absPath, 'utf8');
            const { body: includedBody, attributes } = frontMatter(raw);
            const label = path.basename(absPath);
            let excerpt: string | null = null;
            if (region !== undefined) {
                // A region inside a block this audience may not see is not there
                // for it: nothing is included, and nothing is said about it. The
                // warning for a region the file does not have is made from what
                // this audience sees too, so it names no region of a hidden block.
                const visible = audience?.apply(includedBody, label) ?? includedBody;
                const hidesSome = visible !== includedBody;
                const known = !hidesSome || regionAsShown(includedBody, region) !== null;
                excerpt = known && hidesSome ? regionAsShown(visible, region) ?? ''
                    : takeExcerpt(hidesSome ? visible : includedBody, absPath, null, region);
                if (excerpt === null) return _match;
            } else if (range) {
                excerpt = audience?.apply(includedBody, label, { range }) ?? sliceLines(includedBody, range);
            }
            log(`Including: ${absPath}${excerptLabel(range, region)}`);
            const revision = resolveRevision(attributes);
            const childDir = path.dirname(absPath);
            const childVisited = new Set(visited);
            childVisited.add(absPath);

            // A line range or a region of a markdown file is an excerpt, not a
            // whole document: no TOC stripping, no revision heading, no page break —
            // it is meant to drop into the surrounding prose.
            if (excerpt !== null) {
                return rewriteRelativeImagePaths(
                    resolveIncludes(review ? lowerMarks(excerpt, review) : excerpt,
                        childDir, childVisited, depth + 1, deps, undefined, review, audience), childDir);
            }

            // The audience first: a mark in a block it may not see is not counted.
            const visibleBody = audience?.apply(includedBody, label) ?? includedBody;
            const lowered = review ? lowerMarks(visibleBody, review) : visibleBody;
            documents?.push(describeIncludedDocument(absPath, attributes, stripReviewMarks(lowered)));

            let resolved = resolveIncludes(stripMarkdownToc(lowered), childDir, childVisited, depth + 1, deps, undefined, review, audience);
            if (revision) {
                log(`  Appending Rev. ${revision} to first heading of included file`);
                resolved = appendRevisionToFirstHeading(resolved, revision);
            }
            return `<div style="page-break-before: always;"></div>\n\n${rewriteRelativeImagePaths(resolved, childDir)}`;
        },
    ));
}

interface LineRange { from: number; to: number }

/** Parses a `#L10` / `#L10-L25` / `#L10-25` fragment into 1-indexed inclusive bounds. */
export function parseLineRange(fragment: string | undefined): LineRange | null {
    if (!fragment) return null;
    const m = /^#L(\d+)(?:-L?(\d+))?$/.exec(fragment);
    if (!m) return null;
    const from = parseInt(m[1], 10);
    const to   = m[2] ? parseInt(m[2], 10) : from;
    if (from < 1 || to < from) return null;
    return { from, to };
}

/** Extracts an inclusive 1-indexed line range, clamped to the available lines. */
export function sliceLines(text: string, range: LineRange): string {
    return text.split('\n').slice(range.from - 1, range.to).join('\n');
}

/** What an include takes of its file, for the progress line. */
function excerptLabel(range: LineRange | null, region: string | undefined): string {
    if (region !== undefined) return ` (region ${region.trim()})`;
    return range ? ` (lines ${range.from}–${range.to})` : '';
}

/** A region of a Markdown text that has been through the audience filter; null when it is no longer in it. */
function regionAsShown(text: string, region: string): string | null {
    const result = extractRegion(text, region, { markdown: true, fenced: fenceLines(text, text.split('\n').length) });
    return 'problem' in result ? null : result.text;
}

/**
 * The part of a file an include names: a region, a line range, or all of it.
 * Returns null, after a warning, when the region cannot be taken: the directive
 * then stays as written, and nothing of the file reaches the document.
 */
function takeExcerpt(
    text: string, absPath: string, range: LineRange | null, region: string | undefined, dedent = true,
): string | null {
    if (region === undefined) return range ? sliceLines(text, range) : text;
    const markdown = /^\.(?:md|markdown)$/i.test(path.extname(absPath));
    const result   = extractRegion(text, region, {
        markdown, dedent,
        // A marker in a code sample is part of the sample.
        fenced: markdown ? fenceLines(text, text.split('\n').length) : [],
    });
    if ('problem' in result) {
        log(`WARNING: Cannot include a region of ${absPath}: ${result.problem}`);
        return null;
    }
    if (result.note) log(`WARNING: Include is ambiguous: ${absPath}: ${result.note}`);
    return result.text;
}

/** Maps a file extension to a highlight.js language name. */
function languageForExtension(ext: string): string {
    const map: Record<string, string> = {
        '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript',
        '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
        '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust',
        '.java': 'java', '.kt': 'kotlin', '.swift': 'swift',
        '.cs': 'csharp', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp',
        '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash',
        '.ps1': 'powershell', '.psm1': 'powershell',
        '.sql': 'sql', '.json': 'json', '.yml': 'yaml', '.yaml': 'yaml',
        '.toml': 'toml', '.ini': 'ini', '.xml': 'xml', '.html': 'html',
        '.css': 'css', '.scss': 'scss', '.vb': 'vbnet', '.lua': 'lua', '.php': 'php',
    };
    return map[ext] ?? ext.replace(/^\./, '');
}

/**
 * Quotes a file as a fenced code block, so live source can be pulled into a
 * document instead of pasted (and left to rot). The fence is chosen longer than
 * any backtick run inside the file so content containing its own fences cannot
 * terminate it early.
 *
 * `langOverride` wins over the extension mapping — extensions are only a guess
 * at content (`.config` is usually XML, never a language of its own).
 */
function includeAsCodeBlock(
    absPath: string, range: LineRange | null, langOverride: string | null = null, region?: string,
): string | null {
    const excerpt = takeExcerpt(fs.readFileSync(absPath, 'utf8'), absPath, range, region);
    if (excerpt === null) return null;
    const content = excerpt.replace(/\n+$/, '');
    const lang    = langOverride ?? languageForExtension(path.extname(absPath).toLowerCase());

    const longestRun = Math.max(0, ...[...content.matchAll(/`+/g)].map(m => m[0].length));
    const fence      = '`'.repeat(Math.max(3, longestRun + 1));

    log(`Including as code: ${absPath}${excerptLabel(range, region)}`
        + ` [${lang || 'plain'}${langOverride ? ', overridden' : ''}]`);
    return `${fence}${lang}\n${content}\n${fence}`;
}

/**
 * Renders a delimited data file as a Markdown table, so a parts list or a
 * price table is read from the file that owns it at every export. Returns null,
 * after a warning, for a file with no records: the directive then stays in the
 * document as written, which is what a missing include does too.
 *
 * Blank lines surround the table because a table cannot interrupt a paragraph;
 * a `Table: caption` line under the directive still becomes its caption.
 */
function includeAsTable(
    absPath: string, range: LineRange | null, delimiter: string | null, region?: string,
): string | null {
    const raw  = fs.readFileSync(absPath, 'utf8');
    let   text = range ? sliceDataLines(raw, range) : raw;
    if (region !== undefined) {
        const rows = takeExcerpt(raw, absPath, null, region, false);
        if (rows === null) return null;
        // Rows mean nothing without their header, as with a line range.
        text = `${raw.split('\n', 1)[0]}\n${rows}`;
    }
    const table = tableFromDelimited(text, delimiter ?? sniffDelimiter(raw));
    if (!table) {
        log(`WARNING: Include data file has no rows, skipping: ${absPath}`);
        return null;
    }
    log(`Including as table: ${absPath}${excerptLabel(range, region)} [${table.rows} rows]`);
    return `\n${table.markdown}\n`;
}

/**
 * Renders a sheet of an Excel workbook, or a range of it, as a Markdown table.
 * Returns null, after a warning, when it cannot: the directive then stays as
 * written, as it does for a missing file.
 */
function includeAsWorkbook(absPath: string, reference: string | undefined, lang: string | null): string | null {
    try {
        if (BINARY_WORKBOOK_EXTENSIONS.has(path.extname(absPath).toLowerCase()))
            throw new WorkbookError('this is an older binary Excel format; save it as .xlsx and include that');
        if (lang) throw new WorkbookError('a workbook has no source to quote; leave out the language title');

        const data  = readWorkbookTable(absPath, reference);
        const table = tableFromRecords(data.records, column => data.numeric[column]!);
        for (const warning of data.warnings) log(`WARNING: ${absPath} (sheet ${data.sheet}): ${warning}`);
        // Hidden rows and columns are in the table, as they are in the range the
        // author named, so the progress line says so.
        const hidden = data.hiddenRows + data.hiddenColumns
            ? `, ${data.hiddenRows} hidden rows and ${data.hiddenColumns} hidden columns included` : '';
        log(`Including as table: ${absPath} (sheet ${data.sheet}) [${table.rows} rows${hidden}]`);
        return `\n${table.markdown}\n`;
    } catch (err) {
        if (!(err instanceof WorkbookError)) throw err;
        log(`WARNING: Cannot include ${absPath}: ${err.message}`);
        return null;
    }
}

// All keys from ADMONITION_ALIASES — every alias needs its own container rule.
const CONTAINER_TYPES = [
    // note
    'note',
    // abstract
    'abstract', 'summary', 'tldr',
    // info
    'info', 'todo',
    // tip
    'tip', 'hint', 'important',
    // success
    'success', 'check', 'done',
    // question
    'question', 'help', 'faq',
    // warning
    'warning', 'caution', 'attention',
    // failure
    'failure', 'fail', 'missing',
    // danger
    'danger', 'error',
    // bug
    'bug',
    // example
    'example',
    // quote
    'quote', 'cite',
] as const;

/**
 * Strips markdown-it-attrs attribute syntax from TOC link texts and their anchors.
 *
 * VS Code's Markdown All-in-One (and similar tools) auto-generate TOC entries that
 * include {.class} in both the link text and the slugified anchor, e.g.:
 *   [Migration Information {.page-break-before}](#migration-information-page-break-before)
 *
 * markdown-it-anchor generates the heading ID *after* markdown-it-attrs has already
 * stripped the attribute block, so the actual ID is just `migration-information`.
 * This function corrects both the display text and the anchor before rendering.
 *
 * A review mark in a link text is no attribute block: this also runs on the
 * source file an export writes back, and must not delete a reviewer's comment.
 */
export function cleanTocAttrs(body: string): string {
    return body.replace(
        /(\[[^\]]+?)\s*(\{(?!>>|\+\+|--|==|~~)[^}]+\})\s*\](\(#[^)]*\))/g,
        (_, textPart: string, attrsBlock: string, anchorPart: string) => {
            // Compute the slug suffix the attrs block added to the anchor.
            // e.g. "{.page-break-before}" → "-page-break-before"
            const suffix = '-' + attrsBlock
                .replace(/[{}]/g, '')           // strip braces
                .replace(/\./g, ' ')            // dot → space (class prefix)
                .replace(/#\S+/g, '')           // strip #id values
                .toLowerCase()
                .replace(/[^a-z0-9 -]/g, '')   // strip remaining special chars
                .trim()
                .replace(/\s+/g, '-');          // collapse spaces to hyphens

            const cleanAnchor = anchorPart.endsWith(suffix + ')')
                ? anchorPart.slice(0, -(suffix.length + 1)) + ')'
                : anchorPart;

            return `${textPart}]${cleanAnchor}`;
        },
    );
}

/**
 * The parser that renders a document.
 *
 * A function of its own so its block rules can be compared with those of
 * `blockStructureParser`, which decides where a fence is before this one runs
 * (`parserBlockRules`). The two must agree on every rule that starts a block.
 *
 * @param trademarkSymbols The `Trademark Symbols` key: off keeps `(c)`, `(tm)`
 *                         and `(r)` as typed.
 * @param lang             The document's `Lang`, for the label of a review comment.
 * @param audience         Who the export is for (audience.ts).
 */
async function buildRenderingParser(trademarkSymbols: boolean, lang = 'en', audience: string | null = null): Promise<MarkdownIt.MarkdownIt> {
    // These two ship ESM-only (no CJS build) in their current majors. A plain
    // `import` would down-level to `require()` under our CommonJS output and
    // throw ERR_REQUIRE_ESM on Node < 22; a real dynamic `import()` — which
    // `moduleResolution: nodenext` in tsconfig.json preserves instead of also
    // down-leveling — works on every supported Node version.
    const { default: GithubSlugger } = await import('github-slugger');
    const { default: alerts } = await import('markdown-it-github-alerts');

    const slugger = new GithubSlugger();

    const md = new MarkdownIt({
        html:        true,
        linkify:     true,
        typographer: true,
        highlight(code: string, fenceLang: string, fenceAttrs: string): string {
            // `copy` / `nocopy` after the language overrides `Copy Buttons` for
            // this block; it lands on the <pre> for the HTML export's script.
            const [rawLang, copyFlag] = splitCopyFlagFromLang(fenceLang, fenceAttrs);

            // Mermaid diagrams are pre-rendered to SVG in a post-processing step.
            // Emit a placeholder here; the actual render happens in renderMermaidDiagrams().
            if (rawLang === 'mermaid') {
                return mermaidPlaceholder(code);
            }

            // Graphviz diagrams follow the same placeholder-then-render shape as
            // Mermaid, laid out via the WASM engine in renderGraphvizDiagrams().
            // Both fence names are accepted since either is common in the wild.
            if (rawLang === 'dot' || rawLang === 'graphviz') {
                return graphvizPlaceholder(code);
            }

            // AntV Infographic's DSL, rendered in renderInfographicDiagrams().
            if (rawLang === 'infographic') {
                return infographicPlaceholder(code);
            }

            const [lang, rangeSpec] = splitLangSpec(rawLang);
            const highlightLines    = extractHighlightLines(rangeSpec);

            if (lang && hljs.getLanguage(lang)) {
                try {
                    const highlighted = hljs.highlight(
                        code,
                        { language: lang, ignoreIllegals: true },
                    ).value;
                    return `<pre class="hljs"${copyFlagAttr(copyFlag)}><code>${wrapCodeLines(highlighted, highlightLines)}</code></pre>`;
                } catch { /* fall through to default */ }
            }
            const escaped = md.utils.escapeHtml(code);
            return `<pre class="hljs"${copyFlagAttr(copyFlag)}><code>${wrapCodeLines(escaped, highlightLines)}</code></pre>`;
        },
    })
        .use(compat(anchor), {
            slugify: (s: string) => { slugger.reset(); return slugger.slug(s); },
            permalink: compat(anchor).permalink?.headerLink?.(),
        })
        .use(compat(attrs))
        // Empty options rather than none: under markdown-it 15's own types the
        // katex plugin declares its options parameter required. `{}` is what it
        // defaulted to anyway, so this is a typing accommodation, not a change.
        .use(compat(katex), {})
        .use(compat(alerts))
        .use(compat(footnote))
        .use(compat(abbr))
        .use(compat(mark))
        .use(compat(sub))
        .use(compat(sup))
        .use(compat(deflist))
        .use(compat(ins))
        .use(taskLists)
        .use(mkdocsAdmonitions);

    if (!trademarkSymbols) {
        md.core.ruler.at('replacements', replaceRareTypography);
    }

    registerAdmonitionRenderers(md);
    registerAudienceContainers(md, { parse: markerTokens, shown: marker => isShown(marker, audience) });
    registerLayoutContainers(md);
    registerRedlineMarks(md);
    registerCodeTitles(md);
    registerReviewMarks(md, lang);

    for (const t of CONTAINER_TYPES) {
        md.use(container, t, containerConfig(t));
    }
    registerStepsLayout(md);
    registerQrFence(md);

    return md;
}

/**
 * Renders a Markdown document to the HTML the pipelines start from.
 *
 * @param mdFile      The document, used for include resolution and messages.
 * @param source      Its content, when the caller already has it. `main()` does:
 *                    its source write-back reads the file once (see
 *                    source-writeback.ts), and passing that content back means
 *                    the document is read once per run instead of three times
 *                    (here, in the write-back, and again in `extractFrontmatter`).
 *                    It also means the render sees exactly the bytes that will
 *                    be written to disk rather than the pre-stamp file.
 * @param frontmatter Its parsed frontmatter, likewise — `main()` has already
 *                    built it, and reparsing produced a second copy that could
 *                    in principle disagree with the one steering the export.
 * @param options     `sourceLines` marks headings, images, tables and links
 *                    with their line in this file (see source-lines.ts). Only
 *                    `--lint` asks; an export's HTML carries no marker.
 *                    `audience` is the filter a redline has already run the
 *                    text through, so the blocks of the document and of its
 *                    includes are reported once.
 */
export async function convertMarkdownToHtml(
    mdFile: string,
    source?: string,
    frontmatter?: FrontmatterData,
    deps?: Set<string>,
    options: { sourceLines?: boolean; audience?: AudienceFilter } = {},
): Promise<string> {
    const raw = source ?? fs.readFileSync(mdFile, 'utf8');
    const { body: rawBody } = frontMatter(raw);
    const fm = frontmatter ?? extractFrontmatter(mdFile, raw);
    // `extractFrontmatter` already applies the `Lang` key's default.
    const lang = fm.lang;

    // Review marks come before everything that reads the text: what a reviewer
    // struck or remarked must not be included, substituted or defined.
    // The audience before that, so a mark in a block it may not see is not counted,
    // and before the includes, so a hidden block's own are never read.
    const audience = options.audience ?? audienceFilter(fm.audience);
    const review: ReviewTally = { marks: 0 };
    const reviewed = lowerMarks(audience.apply(rawBody, path.basename(mdFile)), review);

    // Includes are resolved first so variable substitution reaches included
    // files too.
    const documents: IncludedDocument[] = [];
    const resolve = (text: string): string =>
        resolveIncludes(text, path.dirname(mdFile), new Set(), 0, deps, documents, review, audience);
    const lines = options.sourceLines ? new SourceLines(raw) : null;
    let body = lines ? lines.expandIncludes(reviewed, outsideFences, resolve) : resolve(reviewed);
    audience.report();
    for (const warning of reviewMarkWarnings(review.marks, fm.status)) log(warning);
    if (Object.keys(fm.variables).length) body = applyVariables(body, fm.variables);
    // The audience filter ran before the variables were filled in. A marker one
    // of them holds is filtered here, late: the page then leaves the block out,
    // but nothing that reads the text earlier does, so it is said out loud.
    const markerVariables = Object.keys(fm.variables).filter(name => hasMarkerLine(String(fm.variables[name])));
    if (markerVariables.length) {
        log(`WARNING: ${markerVariables.map(n => `{{${n}}}`).join(', ')} holds an audience marker (":::" with "only" or "except"). `
            + 'Markers are read before variables are filled in: write the marker in the document itself');
        body = audience.apply(body, path.basename(mdFile));
    }

    // After the variables, so what the frontmatter says about a signature is
    // shown as written and never read as a placeholder.
    const frontBlocks: string[] = [];
    const approvals = buildApprovalsBlock(fm.approvals, lang);
    for (const warning of approvalWarnings(fm.approvals, fm.status)) log(warning);
    let placedByDirective = false;
    if (APPROVALS_DIRECTIVE.test(body)) {
        body = outsideFences(body, text => text.replace(new RegExp(APPROVALS_DIRECTIVE.source, 'gim'), () => {
            placedByDirective = true;
            return approvals;
        }));
    }
    if (placedByDirective && !approvals) {
        log('WARNING: [!approvals] has nothing to show: the frontmatter has no Approvals');
    }
    if (approvals && !placedByDirective) frontBlocks.push(`${APPROVALS_OPEN}${approvals}${APPROVALS_CLOSE}`);

    if (fm.documentRegister) {
        const register = buildRegisterBlock(documents, lang);
        if (register) frontBlocks.push(`${REGISTER_OPEN}${register}${REGISTER_CLOSE}`);
        else log('WARNING: Document Register has nothing to list: no document is included whole');
    }

    const md = await buildRenderingParser(fm.trademarkSymbols, lang, fm.audience);

    // In front of the content, where they stay in a document with no table of
    // contents; with one, `placeFrontBlocks` moves each to its side of it.
    const markdown = cleanTocAttrs(body);
    lines?.annotate(md, markdown);
    const content: string = [...frontBlocks, hideFrontmatterTable(
        stripAudienceSeparators(restoreReviewMarks(md.render(markdown))))].join('\n');
    const glossaryHtml    = buildGlossary(body, lang);
    const katexStyleBlock = documentUsesKatex(content) ? buildKatexStyleBlock() : '';

    return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${katexStyleBlock}
</head>
<body class="vscode-body vscode-light">

<div class="github-markdown-body">
  <div class="github-markdown-content">
${content}
${glossaryHtml}
  </div>
</div>

</body>
</html>
`;
}

// ── Front matter table suppression ───────────────────────────────────────────

/**
 * If the rendered content starts with a `<table>` before any heading or
 * paragraph, that table is the YAML front matter rendered as HTML (happens when
 * the front-matter package does not recognise the delimiter).  Wrap it in a
 * `<div class="frontmatter-table">` so the CSS rule hides it cleanly.
 */
export function hideFrontmatterTable(html: string): string {
    const firstSignificant = html.search(/<(h[1-6]|p|ul|ol|blockquote|pre|hr)\b/i);
    const firstTable       = html.search(/<table\b/i);

    if (firstTable === -1 || (firstSignificant !== -1 && firstSignificant < firstTable)) {
        return html;
    }

    // Walk forward from firstTable tracking open/close <table> tags so we find
    // the matching </table> even when the frontmatter table contains nested tables.
    let depth = 0;
    let i     = firstTable;
    let tableEnd = -1;
    while (i < html.length) {
        const open  = html.indexOf('<table', i);
        const close = html.indexOf('</table>', i);
        if (open !== -1 && (close === -1 || open < close)) {
            depth++;
            i = open + 6;
        } else if (close !== -1) {
            depth--;
            i = close + 8;
            if (depth === 0) { tableEnd = i; break; }
        } else {
            break;
        }
    }

    if (tableEnd === -1) return html;

    return (
        html.slice(0, firstTable) +
        '<div class="frontmatter-table">' +
        html.slice(firstTable, tableEnd) +
        '</div>' +
        html.slice(tableEnd)
    );
}

// ── Abbreviation glossary ─────────────────────────────────────────────────────

/**
 * Blanks the body of every fenced code block, keeping line numbering intact.
 *
 * The glossary scan reads the raw markdown rather than the token stream, so
 * without this it saw a line inside a code fence as a definition — and
 * markdown-it-abbr, which does read the token stream, did not. A document
 * showing `*[ABBR]: Full form` as an *example* of the syntax therefore grew a
 * glossary entry for it while nothing in the prose was ever abbreviated.
 *
 * The closing fence must be at least as long as the opening one and of the same
 * character, which is what lets a ```` ```` ```` block quote a ``` one — the
 * same rule `includeAsCodeBlock` relies on when it picks a fence.
 */
export function stripFencedCode(body: string): string {
    const lines = body.split('\n');
    let fence: { char: string; length: number } | null = null;

    return lines.map(line => {
        const open = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (!fence) {
            if (open) fence = { char: open[1][0], length: open[1].length };
            return line;                                  // keep the opening fence
        }
        // Inside a block: only a fence of the same character and at least the
        // same length closes it.
        if (open && open[1][0] === fence.char && open[1].length >= fence.length) {
            fence = null;
            return line;
        }
        return '';
    }).join('\n');
}

/**
 * Scans the raw markdown body for abbreviation definitions (`*[ABBR]: Definition`)
 * and returns an HTML glossary section, or an empty string if none are found.
 *
 * The glossary starts on a new page (page-break-before: always) and lists every
 * abbreviation alphabetically in a two-column table, with headings localised to
 * the document language (falls back to English).
 */
export function buildGlossary(body: string, lang: string): string {
    const abbrevRe = /^\*\[([^\]]+)\]:\s*(.+)$/gm;
    const entries  = new Map<string, string>();

    let m: RegExpExecArray | null;
    const prose = stripFencedCode(body);
    while ((m = abbrevRe.exec(prose)) !== null) {
        entries.set(m[1].trim(), m[2].trim());
    }

    if (entries.size === 0) return '';

    const labels = documentLabels(lang);

    const rows = [...entries.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([abbr, def]) =>
            `    <tr><td class="glossary-abbr">${escHtml(abbr)}</td>` +
            `<td class="glossary-def">${escHtml(def)}</td></tr>`,
        )
        .join('\n');

    return `
<div class="glossary-section">
  <h2>${labels.glossaryHeading}</h2>
  <table class="glossary-table">
    <thead><tr><th>${labels.glossaryAbbr}</th><th>${labels.glossaryDef}</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
</div>`;
}

// ── KaTeX CSS inlining ────────────────────────────────────────────────────────

/**
 * Whether the rendered document contains any KaTeX output.
 *
 * Every katex render path tags its wrapper with a `katex*` class — `katex`,
 * `katex-display`, `katex-block`, `katex-html`, `katex-mathml`, and
 * `katex-error` for a formula that failed to parse — and nothing else in the
 * pipeline emits one, so this is exact rather than a heuristic.
 *
 * It matches the *markup*, deliberately, not the word "katex": a document that
 * merely writes about KaTeX mentions it in prose (and the stylesheet itself
 * carries several hundred `.katex` selectors), so a bare-word search would
 * report a hit on essentially everything and gate nothing.
 */
export function documentUsesKatex(renderedHtml: string): boolean {
    return /class="[^"]*\bkatex/.test(renderedHtml);
}

/**
 * Inlines KaTeX's stylesheet with its twenty woff2 faces embedded as data URIs.
 *
 * Only called for documents that actually rendered math — see
 * {@link documentUsesKatex}. The block is ~370 KB, of which ~347 KB is fonts,
 * and it used to be emitted unconditionally: a five-line document with no math
 * exported at 401 KB, ~90% of it KaTeX that nothing on the page referenced.
 */
function buildKatexStyleBlock(): string {
    try {
        const katexCssPath = require.resolve('katex/dist/katex.min.css', { paths: [__dirname] });
        const katexDir = path.dirname(katexCssPath);
        let css = fs.readFileSync(katexCssPath, 'utf8');

        // Keep only woff2, drop woff/ttf fallbacks
        css = css.replace(/(format\(['"]woff2['"]\))\s*,[^;}]+/g, '$1');

        // Strip SVG presentation attributes (WeasyPrint doesn't need them)
        css = css.replace(
            /\b(?:fill|stroke|fill-rule|fill-opacity|stroke-width|stroke-linecap|stroke-linejoin|stroke-miterlimit|stroke-dasharray|stroke-dashoffset|stroke-opacity)\s*:[^;]+;?/g,
            '',
        );

        // Inline woff2 fonts as base64
        css = css.replace(
            /url\(['"]?(?!data:)(fonts\/[^'")]+\.woff2)['"]?\)\s*format\(['"]woff2['"]\)/g,
            (match: string, ref: string) => {
                const fontPath = path.resolve(katexDir, ref);
                if (!fs.existsSync(fontPath)) return match;
                const b64 = fs.readFileSync(fontPath).toString('base64');
                return `url('data:font/woff2;base64,${b64}') format('woff2')`;
            },
        );

        // Drop remaining non-woff2 font URLs
        css = css.replace(/,\s*url\(['"]?fonts\/[^'")]+\.(?:woff|ttf)['"]?\)[^,;]*/g, '');

        log(`KaTeX CSS inlined (${(css.length / 1024).toFixed(0)} KB)`);
        return `<style>\n${css}\n</style>`;
    } catch (err: unknown) {
        log(`WARNING: Could not inline KaTeX CSS: ${(err as Error).message}`);
        return '';
    }
}

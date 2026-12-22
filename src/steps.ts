/**
 * Work-instruction steps: inside `::: steps`, each item of the ordered list is
 * one step, with a number badge, its text, and its first image beside the text.
 *
 * The layout is made on the token stream and not on the rendered HTML, so a
 * nested list, a code sample or a hand-written `<li>` can never be mistaken for
 * a step. The container itself is registered with the other layout containers
 * (`markdown-extras.ts`).
 */

import type MarkdownIt from 'markdown-it';
import { isTag } from './attributes';
import { relativeLuminance, readableTextOn } from './color';
import { resolveStyleMainColor } from './theme';
import { log } from './logger';
import type { StyleFrontmatter } from './types';

type Token     = ReturnType<MarkdownIt.MarkdownIt['parse']>[number];
type StateCore = MarkdownIt.StateCore;

/** A raw `<img>` is the other way an image is written. */
const isImage = (token: Token): boolean =>
    token.type === 'image' || (token.type === 'html_inline' && isTag(token.content.trim(), 'img'));

const isBreak = (token: Token | undefined): boolean =>
    token !== undefined && (token.type === 'softbreak' || token.type === 'hardbreak'
        || (token.type === 'text' && !token.content.trim()));

function htmlToken(state: StateCore, content: string, level: number): Token {
    const token = new state.Token('html_block', '', 0);
    token.content = content;
    token.level = level;
    token.block = true;
    return token;
}

/**
 * The `[open, inline, close]` of a paragraph holding `children`.
 *
 * `from` is the block the children were taken out of. The new paragraph keeps
 * its lines and its text, which is what `--lint` reads a finding's line from
 * (source-lines.ts): without them an image in a step is reported on the line
 * of whatever stood before it.
 */
function paragraph(state: StateCore, children: Token[], level: number, from?: { map: Token['map']; content: string }): Token[] {
    const open = new state.Token('paragraph_open', 'p', 1);
    const inline = new state.Token('inline', '', 0);
    const close = new state.Token('paragraph_close', 'p', -1);
    Object.assign(open, { level, block: true, map: from?.map ?? null });
    Object.assign(inline, { level: level + 1, block: true, children, map: from?.map ?? null, content: from?.content ?? '' });
    Object.assign(close, { level, block: true });
    return [open, inline, close];
}

/**
 * Takes the step's image out of its body: the first one in a paragraph of the
 * item itself. An image in a nested list, a table or a quote belongs to that
 * block and stays there.
 *
 * Returns the blocks for the image column, empty for a step without an image.
 * A `Figure:` paragraph under an image that stood alone goes along with it, so
 * the caption is numbered and printed with its picture.
 */
function takeImage(state: StateCore, body: Token[], level: number): Token[] {
    for (let i = 0; i < body.length; i++) {
        const token = body[i]!;
        if (token.level !== level) continue;

        if (token.type === 'html_block' && isTag(token.content.trim(), 'img')) {
            body.splice(i, 1);
            const img = new state.Token('html_inline', '', 0);
            img.content = token.content.trim();
            return [...paragraph(state, [img], level, { map: token.map, content: '' }), ...takeCaption(body, i, level)];
        }
        if (token.type !== 'paragraph_open') continue;

        const inline = body[i + 1]!;
        const children = (inline.children ?? []).filter(c => !(c.type === 'text' && c.content === ''));
        const at = children.findIndex(isImage);
        if (at === -1) continue;

        // A linked image moves with its link.
        const linked = children[at - 1]?.type === 'link_open' && children[at + 1]?.type === 'link_close';
        const picked = children.splice(linked ? at - 1 : at, linked ? 3 : 1);
        const media = paragraph(state, picked, level, { map: inline.map ?? token.map, content: inline.content });

        while (isBreak(children[0])) children.shift();
        while (isBreak(children.at(-1))) children.pop();
        inline.children = children;

        if (children.length) return media;
        body.splice(i, 3);
        return [...media, ...takeCaption(body, i, level)];
    }
    return [];
}

function takeCaption(body: Token[], at: number, level: number): Token[] {
    const open = body[at];
    const isCaption = open?.type === 'paragraph_open' && open.level === level
        && body[at + 1]!.content.startsWith('Figure:');
    if (!isCaption) return [];
    open.hidden = false;
    body[at + 2]!.hidden = false;
    return body.splice(at, 3);
}

/** Index of the token closing the one at `open`. */
function closeOf(tokens: Token[], open: number, type: string): number {
    let i = open + 1;
    while (i < tokens.length - 1 && !(tokens[i]!.type === type && tokens[i]!.level === tokens[open]!.level)) i++;
    return i;
}

function layoutSteps(state: StateCore): void {
    const tokens = state.tokens;
    const items: Array<{ token: Token; badge: string }> = [];

    tokens.forEach((container, i) => {
        if (container.type !== 'container_steps_open') return;
        const end = closeOf(tokens, i, 'container_steps_close');
        let lists = 0;
        for (let k = i + 1; k < end; k++) {
            const list = tokens[k]!;
            if (list.type !== 'ordered_list_open' || list.level !== container.level + 1) continue;
            lists++;
            let number = Number(list.attrGet('start') ?? 1);
            const listEnd = closeOf(tokens, k, 'ordered_list_close');
            for (let m = k + 1; m < listEnd; m++) {
                const item = tokens[m]!;
                if (item.type !== 'list_item_open' || item.level !== list.level + 1) continue;
                // A step a redline shows as deleted is not one of the steps: it
                // takes no number, so the others read as the new document's.
                const deleted = /(^|\s)rev-removed(\s|$)/.test(String(item.attrGet('class') ?? ''));
                items.push({ token: item, badge: deleted ? '&times;' : String(number++) });
            }
        }
        if (!lists) log('WARNING: ::: steps holds no ordered list, so nothing in it is laid out as a step');
    });

    // Last item first, so a splice never moves an item that is still to be done.
    items.sort((a, b) => tokens.indexOf(b.token) - tokens.indexOf(a.token));

    for (const { token: item, badge } of items) {
        const open = tokens.indexOf(item);
        const close = closeOf(tokens, open, 'list_item_close');
        const level = item.level + 1;
        const body = tokens.slice(open + 1, close);
        const media = takeImage(state, body, level);

        item.attrJoin('class', media.length ? 'md-step md-step-has-media' : 'md-step');
        const text = [htmlToken(state, '<div class="md-step-text">\n', level), ...body, htmlToken(state, '</div>\n', level)];
        const columns = media.length
            ? [
                htmlToken(state, '<div class="md-step-row">\n', level),
                ...text,
                htmlToken(state, '<div class="md-step-media">\n', level),
                ...media,
                htmlToken(state, '</div>\n</div>\n', level),
            ]
            : text;
        tokens.splice(open + 1, close - open - 1,
            htmlToken(state, `<span class="md-step-badge">${badge}</span>\n`, level),
            ...columns);
    }
}

/** Lays out the steps of every `::: steps` container. Call after every other plugin. */
export function registerStepsLayout(md: MarkdownIt.MarkdownIt): void {
    md.core.ruler.push('md_steps', layoutSteps);
}

// ── CSS ───────────────────────────────────────────────────────────────────────

/** White or black, whichever reads on the style's colour; white on the theme's own default. */
function markText(style: string | StyleFrontmatter | null): string {
    const main = resolveStyleMainColor(style);
    if (!main || !Number.isFinite(relativeLuminance(main))) return 'white';
    return readableTextOn(main) === '#ffffff' ? 'white' : 'black';
}

const stepsCss = (text: string): string => `
/* ── Work-instruction steps (::: steps) ─────────────────── */
.md-steps > ol { list-style: none; padding-left: 0; }
.md-steps > ol > li.md-step {
    position: relative;
    margin: 0;
    padding: 0.6em 0 0.6em 2.8em;
    min-height: 2em;
    break-inside: avoid;
    page-break-inside: avoid;
}
.md-step-badge {
    position: absolute;
    top: 0.6em;
    left: 0;
    width: 2em;
    height: 2em;
    line-height: 2em;
    border-radius: 50%;
    text-align: center;
    font-weight: 700;
    background: var(--brand-main, black);
    color: ${text};
}
/* A table and not a flex row: WeasyPrint puts a flex item beside the end of a
   step that is longer than a page, a table cell beside its start. */
.md-step-row { display: table; table-layout: fixed; width: 100%; }
.md-step-row > .md-step-text, .md-step-media { display: table-cell; vertical-align: top; }
.md-step-text { padding-top: 0.25em; }
.md-step-media { width: 42%; padding-left: 1.2em; }
.md-step-text > :first-child, .md-step-media > :first-child { margin-top: 0; }
.md-step-text > :last-child, .md-step-media > :last-child { margin-bottom: 0; }
.md-step-media p { margin: 0 0 0.4em; }
.github-markdown-content .md-step-media img { max-width: 100%; margin: 0 auto; }
.github-markdown-content .md-step-media .md-callouts-sized { margin: 0 auto; }
`;

/** Stacks the image under the text on a phone. HTML export only: WeasyPrint warns about the query. */
const NARROW_CSS = `
@media screen and (max-width: 640px) {
    .md-step-row, .md-step-row > .md-step-text, .md-step-media { display: block; }
    .md-step-media { width: auto; padding: 0.6em 0 0; }
}
`;

const calloutsCss = (text: string): string => `
/* ── Image callouts ─────────────────────────────────────── */
.md-callouts {
    display: inline-block;
    position: relative;
    max-width: 100%;
    line-height: 0;
    vertical-align: top;
}
.md-callouts-sized { display: block; margin: 0.75em auto; }
.github-markdown-content .md-callouts img {
    max-width: 100%;
    margin: 0;
    padding: 0;
    border: 0;
    vertical-align: top;
}
.github-markdown-content .md-callouts-sized > img {
    width: 100% !important;
    height: auto !important;
    max-height: none !important;
}
.md-callout {
    position: absolute;
    box-sizing: border-box;
    width: 1.8em;
    height: 1.8em;
    margin: -0.9em 0 0 -0.9em;
    border: 1.5pt solid white;
    border-radius: 50%;
    background: var(--brand-main, black);
    color: ${text};
    font-family: var(--font-body, sans-serif);
    font-size: 10pt;
    font-style: normal;
    font-weight: 700;
    line-height: 1.5em;
    text-align: center;
}
`;

/**
 * The styles of whichever of the two the document uses; empty for neither.
 *
 * @param screen True for the HTML export, which is also read on narrow screens.
 */
export function buildStepsCss(html: string, style: string | StyleFrontmatter | null, screen = false): string {
    const steps = html.includes('<div class="md-steps">');
    const callouts = html.includes('<span class="md-callouts');
    if (!steps && !callouts) return '';
    const text = markText(style);
    const stepRules = steps ? stepsCss(text) + (screen ? NARROW_CSS : '') : '';
    return `<style>${stepRules}${callouts ? calloutsCss(text) : ''}</style>`;
}

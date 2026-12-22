import type MarkdownIt from 'markdown-it';
import { attrOf, attrPattern, attrValues } from './attributes';
import { escHtml } from './frontmatter';
import { log } from './logger';

/**
 * Code titles: `title="src/index.ts"` in a fence's info string draws a header on
 * the code block.
 *
 * The header sits inside the `<pre>` and in front of its `<code>`. Inside, it
 * takes the block's own background, border and text colour in every theme, light
 * or dark, with no rule per theme. In front of `<code>`, it is not a code line
 * (so it is neither numbered nor highlighted) and the Copy button, which copies
 * the text of `<code>`, does not copy it.
 */

const TITLE_OPEN = '<span class="code-title">';

/**
 * Splits the `title=` out of a fence's info string.
 *
 * Quoting is what `attributes.ts` reads: double quotes, single quotes or a bare
 * word. The title comes back exactly as typed. Markdown's own reading of an info
 * string would resolve backslash escapes in it, and `C:\_work` would lose one.
 *
 * It is taken out before anything else reads the info string: a title holding
 * the word `copy` is not the `copy` flag, and one with no language in front of
 * it is not a language.
 */
export function splitCodeTitle(info: string): { title: string; info: string } {
    // `attrOf` wants whitespace in front of a name; the title may come first.
    const spaced = ` ${info}`;
    const title  = attrOf(spaced, 'title');
    if (title === null) return { title: '', info };
    return { title: title.trim(), info: spaced.replace(attrPattern('title'), ' ').trim() };
}

/**
 * Wraps the parser's fence rule, whatever it is by then, so highlighting, line
 * ranges, copy flags and `{.class}` attributes keep working as they do without a
 * title.
 *
 * A diagram fence renders a placeholder that becomes an image, which has no
 * header to put a title in. The title is left out, and said to be.
 */
export function registerCodeTitles(md: MarkdownIt.MarkdownIt): void {
    const renderFence = md.renderer.rules.fence!;
    md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx];
        const { title, info } = splitCodeTitle(token.info);
        if (info === token.info) return renderFence(tokens, idx, options, env, self);

        // A copy, so the token keeps the info string the author wrote.
        const untitled = Object.assign(Object.create(Object.getPrototypeOf(token)) as typeof token, token, { info });
        const html = renderFence([untitled], 0, options, env, self);
        if (!title) return html;

        const pre = /^<pre\b[^>]*>/.exec(html)?.[0] ?? '';
        if (!attrValues(pre, 'class').includes('hljs')) {
            log(`WARNING: A diagram has no header to show the title "${title}" in; put a "Figure: ${title}" line under it`);
            return html;
        }
        return `${pre}${TITLE_OPEN}${escHtml(title)}</span>${html.slice(pre.length)}`;
    };
}

/** Whether a rendered document has a titled code block, and so needs {@link CODE_TITLE_CSS}. */
export function hasCodeTitles(html: string): boolean {
    return html.includes(TITLE_OPEN);
}

/**
 * The header's look. The line under it is a neutral grey that shows on a light
 * and on a dark block; everything else is the block's own.
 */
export const CODE_TITLE_CSS = `
/* ── Code titles (title="…" on a fence) ─────────────────── */
.code-title {
    display: block;
    margin: 0 0 0.6em;
    padding: 0.4em 0;
    border-bottom: 1px solid rgba(128, 128, 128, 0.4);
    font-weight: 600;
    white-space: normal;
    overflow-wrap: anywhere;
    break-after: avoid;
}
/* Room for the Copy button of the HTML export. */
pre.has-copy-button > .code-title { padding-right: 5.5em; }`;

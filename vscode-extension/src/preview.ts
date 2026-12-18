import * as fs from 'fs';
import * as path from 'path';

/**
 * Theming for VS Code's built-in Markdown preview.
 *
 * The CLI writes a preview kit (`--preview-kit <dir>`): one stylesheet per theme
 * and style, built from the export's own CSS, plus `preview-plugin.js`, the
 * module that decides which stylesheet a document gets. This file is the thin
 * part that lives in the editor: it loads that kit, and registers a markdown-it
 * plugin that wraps a themed document in the markup the stylesheet targets.
 *
 * The decision itself is deliberately *not* made here. `selectPreview` comes
 * from the kit, so the preview picks a theme with exactly the code the CLI ships
 * — the same code Markdown Preview Enhanced runs — rather than a second
 * implementation in the extension that could quietly disagree with the export.
 *
 * No `vscode` import, so `node --test` can load it.
 */

/** The subset of the kit's `index.json` this file reads. */
export interface PreviewKitIndex {
    schema: number;
    generator: string;
}

/** What `preview-plugin.js` exports that the extension uses. */
export interface PreviewKitModule {
    selectPreview(markdown: string, index: unknown, options: {
        forcedTheme?: string | null;
        envTheme?: string | null;
        resolved?: { theme: string; style: string | null } | null;
    }): { theme: string; file: string } | null;
    styleElement(css: string): string;
    PREVIEW_OPEN: string;
    PREVIEW_CLOSE: string;
    /** Absent from kits written before the cover: such a kit shows no cover. */
    PREVIEW_BODY_OPEN?: string;
    PREVIEW_BODY_CLOSE?: string;
}

/** The kit schema this extension understands. */
export const PREVIEW_KIT_SCHEMA = 1;

/** A kit loaded from disk. */
export interface PreviewKit {
    dir: string;
    index: PreviewKitIndex;
    module: PreviewKitModule;
    /** A stylesheet's text, or null when the kit has no such file. Cached. */
    css(file: string): string | null;
}

/**
 * Loads the kit in `dir`, or returns null when there is none usable.
 *
 * The module is required fresh every time — dropping Node's cache entry first —
 * because a regenerated kit writes a new `preview-plugin.js` over the old one,
 * and a cached copy would keep choosing stylesheets with the previous CLI's rules.
 */
export function loadPreviewKit(dir: string): PreviewKit | null {
    const indexFile = path.join(dir, 'index.json');
    const moduleFile = path.join(dir, 'preview-plugin.js');
    let index: PreviewKitIndex;
    try {
        index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as PreviewKitIndex;
    } catch {
        return null;
    }
    if (index.schema !== PREVIEW_KIT_SCHEMA || !fs.existsSync(moduleFile)) return null;

    let module: PreviewKitModule;
    try {
        const resolved = require.resolve(moduleFile);
        delete require.cache[resolved];
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        module = require(resolved) as PreviewKitModule;
    } catch {
        return null;
    }
    if (typeof module.selectPreview !== 'function') return null;

    const root = path.resolve(dir);
    const cache = new Map<string, string | null>();
    const css = (file: string): string | null => {
        if (cache.has(file)) return cache.get(file) ?? null;
        const target = path.resolve(root, file);
        // The kit names its own files; one that points outside the kit is not one.
        let text: string | null = null;
        if (target.startsWith(root + path.sep)) {
            try { text = fs.readFileSync(target, 'utf8'); } catch { text = null; }
        }
        cache.set(file, text);
        return text;
    };
    return { dir, index, module, css };
}

/** What the plugin asks the editor at render time. */
export interface PreviewHost {
    /** The current kit, or null while none has been generated. */
    kit(): PreviewKit | null;
    /** `platenMarkdownExport.preview.enabled`. */
    enabled(): boolean;
    /** The `theme` setting — beats the document, as `--theme` does. */
    forcedTheme(): string | null;
    /** `EXPORT_THEME` as an export would see it. */
    envTheme(): string | null;
    /** `platenMarkdownExport.preview.cover`. Absent: no cover. */
    coverEnabled?(): boolean;
    /**
     * The cover built for a document, by its URI, or null while none is. It may
     * be the previous build's while a newer one runs, so typing in the
     * frontmatter does not blank the cover on every keystroke.
     */
    cover?(document: string): PreviewCover | null;
    /**
     * The theme and style the exporter resolved for a document with this
     * source, project defaults included, or null when no finished cover says.
     * Asked at parse time: VS Code tokenizes with no `currentDocument` (its
     * tokens are cached per document) and names the document only to the
     * renderer, so this is matched by the source's frontmatter instead.
     */
    coverResolved?(source: string): { theme: string; style: string | null } | null;
}

/**
 * A document's cover as the CLI's `--preview-cover` built it, or why it could not.
 * `html` is null for a document that gets no cover (an html-only `Mode`, say);
 * `theme` and `style` still say what the exporter resolved, for the body.
 */
export type PreviewCover =
    | { theme: string; style: string | null; html: string | null; css: string }
    | { error: string };

/**
 * The frame the cover's sheet sits in: as wide as the pane, never wider than
 * the paper, and the sheet scaled to fill it (`zoom` by typed arithmetic, which
 * VS Code's Chromium supports). `overflow: hidden` clips what spills past the
 * sheet, as the PDF page clips it. `--page-width` comes with the cover's CSS.
 */
export const COVER_FRAME_CSS = [
    '#pme-preview > .pme-cover { container-type: inline-size; overflow: hidden; margin: 0 auto 2em;'
        + ' max-width: var(--page-width, 210mm); }',
    '#pme-preview > .pme-cover .cover-page { zoom: calc(100cqw / var(--page-width, 210mm)); page-break-after: auto; }',
    '#pme-preview > .pme-cover-error { font-size: 0.85em; padding: 0.4em 0.8em; margin: 0 0 1em;'
        + ' border: 1px solid rgba(200, 50, 50, 0.6); border-radius: 4px; }',
].join('\n');

function escapeHtml(text: string): string {
    return text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}

/**
 * The cover's markup for the renderer: outside the body and content levels, so
 * the body's rules cannot reach it, then those levels reopened. A failure is a
 * slim one-line box; the full reason is in the extension's output channel.
 * Empty for no cover, or for a kit too old to say how to step out of the body.
 */
export function renderCover(entry: PreviewCover | null, module: PreviewKitModule, line: string | null): string {
    if (!entry || !module.PREVIEW_BODY_CLOSE || !module.PREVIEW_BODY_OPEN) return '';
    // Scroll sync maps the cover to the frontmatter's lines.
    const at = scrollLine(line);
    let inner: string;
    if ('error' in entry) {
        inner = `<div class="pme-cover-error code-line"${at}>Cover: ${escapeHtml(entry.error)}</div>`;
    } else if (entry.html) {
        inner = `<div class="pme-cover code-line"${at}>${entry.html}</div>${module.styleElement(entry.css)}`;
    } else {
        return '';
    }
    return `${module.PREVIEW_BODY_CLOSE}${inner}${module.styleElement(COVER_FRAME_CSS)}${module.PREVIEW_BODY_OPEN}`;
}

function scrollLine(line: string | null): string {
    return line === null ? '' : ` data-line="${escapeHtml(line)}"`;
}

/**
 * The failure box for a document the kit could not theme: an unknown theme,
 * most often, which is also why there is no cover. No wrapper to step out of
 * and no scope to style it by, so it carries its own style.
 */
export function renderBareCoverError(entry: PreviewCover | null, line: string | null): string {
    if (!entry || !('error' in entry)) return '';
    return `<div class="pme-cover-error code-line"${scrollLine(line)} style="font-size: 0.85em; padding: 0.4em 0.8em;`
        + ` margin: 0 0 1em; border: 1px solid rgba(200, 50, 50, 0.6); border-radius: 4px;">Cover: ${escapeHtml(entry.error)}</div>`;
}

/** Token types the plugin adds. */
export const OPEN_TOKEN = 'platen_markdown_export_preview_open';
export const CLOSE_TOKEN = 'platen_markdown_export_preview_close';
export const SCROLL_OPEN_TOKEN = 'platen_markdown_export_preview_scroll_open';
export const SCROLL_CLOSE_TOKEN = 'platen_markdown_export_preview_scroll_close';
export const COVER_TOKEN = 'platen_markdown_export_preview_cover';

/** Must match `SCROLL_CLASS` in the CLI's preview-plugin.ts, which the kit CSS styles. */
export const SCROLL_CLASS = 'pme-scroll';

/* Structural types for the slice of markdown-it this plugin touches, so the
   extension needs no markdown-it dependency of its own — VS Code hands it the
   instance. */
export interface Token {
    type: string; meta: unknown; block: boolean; nesting: number;
    map?: [number, number] | null;
    attrGet?(name: string): string | null;
}
/** What VS Code puts in markdown-it's env: the document being rendered. */
export interface PreviewEnv { currentDocument?: { toString(): string } }
export interface CoreState {
    src: string; tokens: Token[]; env?: PreviewEnv;
    Token: new (type: string, tag: string, nesting: number) => Token;
}
export interface MarkdownItLike {
    core: { ruler: { push(name: string, rule: (state: CoreState) => void): void } };
    renderer: {
        rules: Record<string, ((tokens: Token[], idx: number, options?: unknown, env?: PreviewEnv) => string) | undefined>;
    };
}

/** The cover token's `meta` in a document the kit did not theme. */
const BARE = 'bare';

function coverToken(state: CoreState, bare: boolean): CoreState['tokens'][number] {
    const token = new state.Token(COVER_TOKEN, 'div', 0);
    token.block = true;
    token.map = state.tokens.find(t => t.type === 'front_matter')?.map ?? [0, 1];
    token.meta = bare ? BARE : null;
    return token;
}

/**
 * The markdown-it plugin VS Code's preview loads through `extendMarkdownIt`.
 *
 * A core rule brackets the whole token stream with an open and a close token
 * when the document should be themed; the renderer turns them into the wrapper
 * and a trailing `<style>`. The stylesheet is resolved again at render time
 * rather than baked into the token, because VS Code caches tokens per document
 * and a regenerated kit has to show up on the next refresh.
 *
 * Registered once and consulted on every render, so turning the setting off or
 * regenerating the kit needs no reload of the preview's engine.
 */
export function previewMarkdownItPlugin(host: PreviewHost): (md: MarkdownItLike) => void {
    return (md) => {
        md.core.ruler.push('platen_markdown_export_preview', (state) => {
            if (!host.enabled()) return;
            const kit = host.kit();
            if (!kit) return;
            const covers = Boolean(host.cover && host.coverEnabled?.());
            const pick = kit.module.selectPreview(state.src, kit.index, {
                forcedTheme: host.forcedTheme(),
                envTheme: host.envTheme(),
                // What the exporter resolved, project defaults included, so the
                // body agrees with the cover and the PDF.
                resolved: covers ? host.coverResolved?.(state.src) ?? null : null,
            });
            if (!pick || kit.css(pick.file) === null) {
                // Unthemed. If the extension built (or failed) a cover for this
                // document, a failure still has to show; only the renderer
                // knows the document, so it decides.
                if (covers) state.tokens.unshift(coverToken(state, true));
                return;
            }

            const open = new state.Token(OPEN_TOKEN, '', 1);
            open.block = true;
            open.meta = pick.file;
            const close = new state.Token(CLOSE_TOKEN, '', -1);
            close.block = true;
            close.meta = pick.file;
            state.tokens.unshift(open);
            state.tokens.push(close);
            if (covers) {
                // Right after the opening wrapper, carrying the frontmatter's
                // lines, which VS Code turns into the cover's `data-line`. Which
                // cover it shows is the renderer's call: only it knows the document.
                state.tokens.splice(1, 0, coverToken(state, false));
            }
            boxTables(state);
        });

        md.renderer.rules[OPEN_TOKEN] = (tokens, idx) => {
            const kit = host.kit();
            const css = kit ? kit.css(String(tokens[idx].meta)) : null;
            return kit && css !== null ? kit.module.PREVIEW_OPEN : '';
        };
        md.renderer.rules[CLOSE_TOKEN] = (tokens, idx) => {
            const kit = host.kit();
            const css = kit ? kit.css(String(tokens[idx].meta)) : null;
            return kit && css !== null ? `${kit.module.PREVIEW_CLOSE}${kit.module.styleElement(css)}` : '';
        };
        md.renderer.rules[COVER_TOKEN] = (tokens, idx, _options, env) => {
            const kit = host.kit();
            const document = env?.currentDocument?.toString();
            if (!kit || !document || !host.coverEnabled?.() || !host.cover) return '';
            const token = tokens[idx];
            const line = token.attrGet?.('data-line') ?? (token.map ? String(token.map[0]) : null);
            return token.meta === BARE
                ? renderBareCoverError(host.cover(document), line)
                : renderCover(host.cover(document), kit.module, line);
        };
        md.renderer.rules[SCROLL_OPEN_TOKEN] = () => (host.kit() ? `<div class="${SCROLL_CLASS}">` : '');
        md.renderer.rules[SCROLL_CLOSE_TOKEN] = () => (host.kit() ? '</div>' : '');
    };
}

/**
 * Puts each outermost table of a themed document in a box that scrolls sideways.
 *
 * A table wider than the preview pane otherwise widens the whole page, and the
 * pane scrolls every paragraph along with it. Done with tokens rather than by
 * post-processing the rendered HTML: several preview extensions (Mermaid, Marp,
 * GitHub styles) replace `renderer.render`, and not all of them call the one
 * they replaced — a wrapper there silently vanished in a real editor, while
 * token rules are honoured by every renderer.
 */
function boxTables(state: CoreState): void {
    const out: Token[] = [];
    let depth = 0;
    for (const token of state.tokens) {
        if (token.type === 'table_open' && depth++ === 0) {
            const box = new state.Token(SCROLL_OPEN_TOKEN, 'div', 1);
            box.block = true;
            out.push(box);
        }
        out.push(token);
        if (token.type === 'table_close' && depth > 0 && --depth === 0) {
            const box = new state.Token(SCROLL_CLOSE_TOKEN, 'div', -1);
            box.block = true;
            out.push(box);
        }
    }
    state.tokens.splice(0, state.tokens.length, ...out);
}

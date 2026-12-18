/**
 * The cover for the live preview (`--preview-cover`, ADR 0001).
 *
 * The VS Code extension sends the editor's unsaved text and gets back the
 * cover's HTML and CSS, built by the same `buildCoverPage` the PDF uses, so the
 * cover keeps one implementation. The document's path only locates its assets,
 * its project defaults and its theme roots; nothing is written to disk.
 */

import * as fs   from 'fs';
import * as path from 'path';
import { parseModes, resolveThemeRoots } from './cli';
import { buildCoverPage, buildStyleOverrideCss, PREVIEW_COVER_IMAGE, validateDocumentColors } from './cover';
import { buildPageMetricsCss, buildThemeVarsCss } from './css';
import { extractFrontmatter } from './frontmatter';
import { resolveThemeName } from './plan';
import { scopeForPreview } from './preview-css';
import { discoveredFrontmatterDefaults } from './projectconfig';
import { applyLogoOverride, applyStyleOverrides, setActiveTheme, setThemeRoots } from './theme';

/** Bumped when the shape of {@link PreviewCover} changes. */
export const PREVIEW_COVER_SCHEMA = 1;

/** What `--preview-cover` prints, as one JSON object. */
export interface PreviewCover {
    schema: number;
    /** The theme's folder name, the identity `--theme` and the preview kit use. */
    theme: string;
    /** The named style, or null for none or a custom `Style` mapping. */
    style: string | null;
    /** The cover's markup, or null when the document gets no cover. */
    html: string | null;
    /** The cover's CSS, scoped under `#pme-preview`; '' without a cover. */
    css: string;
    /** Absolute paths of the local files the cover read, for a file watcher. */
    deps: string[];
}

export interface PreviewCoverInput {
    /** The document's path: assets, project defaults and theme roots resolve from it. */
    file: string;
    /** The document's text, which need not be saved. */
    source: string;
    /** `--theme`, which beats the document's `Theme`. */
    forcedTheme: string | null;
    /** `--theme-path` values. */
    themePaths: readonly string[];
    /** Fetch remote images (HTTPS only), or give each a placeholder. */
    remoteImages: boolean;
    env?: NodeJS.ProcessEnv;
}

/**
 * Whether a document gets a cover in the preview: its `Mode` includes `pdf` and
 * `Cover Page` is not false. An html-only document gets nothing, not a banner.
 */
export function wantsPreviewCover(mode: string | null, coverPage: boolean): boolean {
    return coverPage && parseModes(mode).modes.includes('pdf');
}

/**
 * Gives an SVG whose root says `width="100%"` / `height="100%"` its viewBox size.
 *
 * Chromium sizes such an SVG to zero in a box that shrinks to fit it, where
 * WeasyPrint falls back to the viewBox: `platen`'s cover wordmark vanished from
 * the preview while the PDF showed it. Only `data:` SVGs are touched.
 */
export function sizePercentSvgs(text: string): string {
    return text.replace(/data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/g, (whole, b64: string) => {
        const svg = Buffer.from(b64, 'base64').toString('utf8');
        const root = /<svg\b[^>]*>/i.exec(svg);
        if (!root || !/\s(?:width|height)\s*=\s*["'][^"']*%["']/i.test(root[0])) return whole;
        const box = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(root[0]);
        if (!box) return whole;
        const sized = root[0]
            .replace(/\swidth\s*=\s*["'][^"']*%["']/i, () => ` width="${box[1]}"`)
            .replace(/\sheight\s*=\s*["'][^"']*%["']/i, () => ` height="${box[2]}"`);
        return `data:image/svg+xml;base64,${Buffer.from(svg.replace(root[0], () => sized)).toString('base64')}`;
    });
}

/**
 * A theme's optional `css/cover.preview.css` beside its `cover.css`, applied
 * only in the preview, for where WeasyPrint and Chromium lay out the same cover
 * CSS differently. The PDF never reads it.
 */
export function previewCoverOverrides(coverCssFile: string): { css: string; file: string | null } {
    const file = path.join(path.dirname(coverCssFile), 'cover.preview.css');
    return fs.existsSync(file) ? { css: fs.readFileSync(file, 'utf8'), file } : { css: '', file: null };
}

function stripStyleTags(css: string): string {
    return css.replace(/<\/?style\b[^>]*>/gi, '');
}

export async function buildPreviewCover(input: PreviewCoverInput): Promise<PreviewCover> {
    const env = input.env ?? process.env;
    const file = path.resolve(input.file);
    const dir = path.dirname(file);

    // The export's own order (see main()): defaults, frontmatter, theme roots
    // from the document's directory, theme, style and logo overrides, colours.
    const defaults = discoveredFrontmatterDefaults(dir);
    const fm = extractFrontmatter(file, input.source, defaults.values);
    setThemeRoots(resolveThemeRoots(input.themePaths, env, dir));
    const theme = setActiveTheme(resolveThemeName(input.forcedTheme, fm.theme, env));
    applyStyleOverrides(fm.style);
    applyLogoOverride(fm.logo);
    validateDocumentColors(fm);

    const result: PreviewCover = {
        schema: PREVIEW_COVER_SCHEMA,
        theme: path.basename(theme.dir),
        style: typeof fm.style === 'string' ? fm.style : null,
        html: null,
        css: '',
        deps: [],
    };
    if (!wantsPreviewCover(fm.mode, fm.coverPage)) return result;

    // The project defaults files too: editing one changes the cover as surely
    // as editing the document does.
    const deps = new Set<string>(Object.values(defaults.sources).map(f => path.resolve(f)));
    const cover = await buildCoverPage({
        title: fm.title, documentInfo: fm.documentInfo, revisions: fm.revisions,
        revisionsVisible: fm.revisionsVisible, coverLogo: fm.coverLogo,
        style: fm.style, baseDir: dir,
        coverSlogan: fm.coverSlogan, coverAddress: fm.coverAddress,
        coverFooterLogo: fm.coverFooterLogo, coverTitleColor: fm.coverTitleColor,
        deps, preview: { ...PREVIEW_COVER_IMAGE, remoteImages: input.remoteImages },
    });
    if (!cover) return result;

    const overrides = previewCoverOverrides(theme.coverCssFile);
    if (overrides.file) deps.add(overrides.file);
    deps.add(theme.coverCssFile);

    const sheet = stripStyleTags(
        `${buildPageMetricsCss(fm.pageSize, fm.margins, fm.orientation)}\n${cover.css}\n${overrides.css}`);
    // The document's palette and its `Style` colour, as the PDF's <head> has
    // them, set on the cover's frame. The preview kit only knows a theme's named
    // styles, so a `Style: { Color: … }` would otherwise never reach the cover.
    const vars = scopeForPreview(stripStyleTags(buildThemeVarsCss() + buildStyleOverrideCss(fm.style)))
        .rules.replaceAll('#pme-preview', '#pme-preview > .pme-cover');

    return {
        ...result,
        html: sizePercentSvgs(cover.html),
        css: `${vars}\n${sizePercentSvgs(scopeForPreview(sheet).rules)}`,
        deps: [...deps],
    };
}

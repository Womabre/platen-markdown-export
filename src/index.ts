#!/usr/bin/env node
'use strict';

import { findWeasyprint } from './bootstrap';
import { standaloneCommand } from './commands';
import { runBatch } from './batch';
import { discoveredFrontmatterDefaults, type FrontmatterDefaults } from './projectconfig';
import * as fs                      from 'fs';
import frontMatter                  from 'front-matter';
import * as path                    from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version: APP_VERSION } = require('../package.json') as { version: string };
import { parseArgs, resolveThemeRoots } from './cli';
import { buildPreviewCover } from './preview-cover';
import { resolveExportPlan, resolveThemeName, resolveInputPaths, baseNameOf, type ExportPlan } from './plan';
import { log, logResult }            from './logger';
import { extractFrontmatter, isReleasedStatus } from './frontmatter';
import { convertMarkdownToHtml, countReviewMarks, sourceForAudience } from './markdown';
import { buildUncontrolledCopyCss } from './uncontrolled-copy';
import { isReviewOverdue, reviewDateWarnings, reviewLintFindings } from './review-date';
import { openSourceDocument, type SourceDocument } from './source-writeback';
import { inlineImages, injectLogoElements, checkLocalImages, type PageGeometry } from './images';
import { buildCoverPage, buildHtmlBanner, HTML_BANNER_CSS, buildStyleOverrideCss, resolveStyleMainColor, validateDocumentColors } from './cover';
import { setActiveTheme, applyStyleOverrides, applyLogoOverride, setThemeRoots } from './theme';
import { buildCopyButtonCss, buildCopyButtonScript, copyAccentColor, documentWantsCopyButtons } from './copy-buttons';
import { buildPageCss, buildPageMetricsCss, buildPageRefCss, buildFallbackFontStyles, buildHljsStyleBlock, buildThemeVarsCss, HTML_BODY_CSS, buildHtmlDarkModeCss } from './css';
import { buildIconStyles, inlineRemoteStylesheets, inlineLocalStylesheet, clearCssImportCache } from './stylesheets';
import { injectTocWrapper, rebuildToc, tocHeadings, inlineAlertIconColors, inlineAdmonitionIconColors, inlineHexColorCode, replaceTaskListInputs, wrapEmoji, numberHeadings, buildCaptionIndex, injectCaptionIndexes, placeFrontBlocks, buildWatermark, buildClassificationHeader, injectPageChrome, addBodyClasses, injectDocumentMetadata, injectCodeFontDefaults, TASK_LIST_CSS, HEADING_ICON_CSS, EMOJI_CSS, TABLE_FIT_CSS } from './html';
import { renderMermaidDiagrams, MERMAID_CSS, hasMermaidPlaceholders, mermaidUnavailableReason } from './mermaid';
import { renderGraphvizDiagrams, GRAPHVIZ_CSS, hasGraphvizPlaceholders } from './graphviz';
import { renderInfographicDiagrams, INFOGRAPHIC_CSS, hasInfographicPlaceholders } from './infographic';
import type { InfographicIconProvider } from './config';
import { renderDrawioDiagrams } from './drawio';
import { applyCaptions, markDenseTables } from './markdown-extras';
import { buildStepsCss } from './steps';
import { buildQrCss } from './qr';
import { applyCallouts, checkCallouts } from './callouts';
import { documentLabels }           from './labels';
import { FRONT_BLOCKS_CSS, hasFrontBlocks } from './front-blocks';
import { buildReviewCss } from './review-marks';
import { lintRenderedHtml, type LintRule } from './lint';
import { markHtmlLines } from './source-lines';
import { REDLINE_CSS } from './redline';
import { findRefProblems, resolveNumberedRefs } from './numbered-refs';
import { hasAppendices } from './appendices';
import { CODE_TITLE_CSS, hasCodeTitles } from './code-titles';
import { buildRedline, hasRedline, redlineOutputPath, type Redline } from './redline-run';
import { prepareReleaseTag, commitAndTag, type ReleaseTag } from './release-tag';
import { startServer, exportPdf, colorEmojiRenderingSupported, allowedProtocolsSupported, weasyprintSupports } from './weasyprint';
import { applyPdfForms, hasFormFields, pdfFormsProblem, PDF_FORMS_CSS } from './pdf-forms';
import { attachSourceProblem, sourceAttachment, type PdfAttachment } from './pdf-attachments';
import { startWatch }             from './watch';
import { spawn } from 'child_process';
import { nonNodeChildEnv } from './childenv';
import { hasMarkerLine, sameAudience } from './audience';
import { resolveProfile, type Profile } from './profiles';
import { outputNameFrom, parseOutputPattern, type OutputPattern } from './output-pattern';
import { validate }                 from './validate';
import { writeFileAtomic }          from './fsutil';
import { summarizePdf }             from './pdfinfo';
import { literal }                  from './strings';
import { CONFIG_WARNINGS }           from './config';
import { setQuiet, resetWarnings, warningCount } from './logger';
import { ExitError }                from './errors';
import type { FrontmatterData, CoverPage, ExportResult } from './types';

/**
 * Fails the run when `--strict` was given and anything warned.
 *
 * Checked AFTER the output is written, deliberately. A warning means the
 * document has a problem, not that the export could not happen — and seeing the
 * broken artifact is usually how you work out what the warning meant. So the
 * file is produced and the exit code is what refuses it.
 */
function assertNoWarnings(strict: boolean, outputWritten = true): void {
    const n = warningCount();
    if (!strict || n === 0) return;
    throw new ExitError(
        `--strict: ${n} warning${n === 1 ? '' : 's'} raised — see the log above.` +
        (outputWritten ? '\n  The output was still written; the exit code is what refuses it.' : ''), 6);
}

/** A run that produced no output and therefore read nothing worth watching. */
const NOTHING_EXPORTED: ExportResult = { sourceWritten: null, dependencies: [] };

// ── Shared heavy preprocessing ────────────────────────────────────────────────

/** How the shared diagram step renders. Every field optional, with safe defaults. */
export interface DiagramOptions {
    /**
     * Whether diagrams strip emoji before embedding. Default true (the safe,
     * historical behaviour); `main()` passes false only once
     * `colorEmojiRenderingSupported` has confirmed the target WeasyPrint can
     * render them — see weasyprint.ts.
     */
    stripDiagramEmoji?: boolean;
    /** Where ```infographic icons come from. Default: CONFIG.infographicIcons. */
    infographicIcons?: InfographicIconProvider;
    /** Document language (`Lang`), for the caption labels. Default: English. */
    lang?: string;
}

/**
 * Runs the expensive content transformations shared by the PDF and HTML
 * pipelines exactly once: Mermaid rendering (headless Chromium), Graphviz
 * rendering (WASM), infographics (AntV SSR, in a worker thread), draw.io
 * exports, and image inlining. When both modes are requested this halves the
 * heavy work.
 */
export async function renderDiagramsAndImages(
    htmlContent: string,
    htmlFile: string,
    geometry?: PageGeometry,
    deps?: Set<string>,
    opts: DiagramOptions = {},
): Promise<string> {
    const stripDiagramEmoji = opts.stripDiagramEmoji ?? true;

    log('Rendering Mermaid diagrams...');
    htmlContent = await renderMermaidDiagrams(htmlContent, stripDiagramEmoji);

    log('Rendering Graphviz diagrams...');
    htmlContent = await renderGraphvizDiagrams(htmlContent, stripDiagramEmoji);

    htmlContent = await renderInfographicDiagrams(htmlContent, {
        stripEmoji: stripDiagramEmoji,
        iconProvider: opts.infographicIcons,
    });

    // Table/Figure captions run here, not inside markdown.ts's render step: a
    // Mermaid diagram is still an unrendered code fence at that point, not yet
    // the <img> its "Figure: ..." caption needs to attach to.
    htmlContent = applyCaptions(htmlContent, opts.lang);
    // Reported here, once, and filled in per output, after the headings are numbered.
    for (const { message } of findRefProblems(htmlContent)) log(`WARNING: ${message}`);
    htmlContent = markDenseTables(htmlContent);

    // Replace emoji with Twemoji <img>s before inlining so they're embedded as
    // data URIs (baseline-aligned, font-independent) in the same pass.
    htmlContent = wrapEmoji(htmlContent);

    // draw.io is rendered per output mode (PNG for PDF, dual SVG for HTML) in the
    // respective pipelines — inlineImages skips .drawio sources so they survive
    // this shared step untouched.
    log('Inlining images...');
    // The cap an oversized photo is resized to comes from the document's own
    // page, not from a fixed A4 portrait assumption — see `bodyImageCap`.
    htmlContent = await inlineImages(htmlContent, htmlFile, geometry, deps);
    // Last: the markers' box is sized from the inlined image.
    return applyCallouts(htmlContent, geometry);
}

// ── Shared pipeline stages ────────────────────────────────────────────────────

/**
 * Colour and control passes both output modes need, in an order that matters:
 * the icon-colour passes rewrite class-driven accents into inline styles (which
 * WeasyPrint needs and the HTML export is happy with), and the task-list pass
 * swaps real `<input>` elements for glyphs, or, for a PDF with `PDF Forms` on
 * (`formLang` is then the document's language), for fields to fill in.
 */
function applyInlineColorPasses(htmlContent: string, formLang: string | null = null): string {
    htmlContent = inlineAlertIconColors(htmlContent);
    htmlContent = inlineAdmonitionIconColors(htmlContent);
    htmlContent = inlineHexColorCode(htmlContent);
    return formLang === null ? replaceTaskListInputs(htmlContent) : applyPdfForms(htmlContent, formLang);
}

/**
 * The tail both pipelines end on: wrap the source TOC, rebuild it from every
 * heading in the merged document, then append the caption indexes.
 *
 * Order is load-bearing. `rebuildToc` reads heading text with tags stripped, so
 * anything that changes heading text (numbering, in particular) must already
 * have run; and the caption indexes are built from the finished document so
 * they cannot disagree with it.
 */
function finishDocument(
    htmlContent: string,
    fm: Pick<FrontmatterData, 'tocDepth' | 'listOfTables' | 'listOfFigures' | 'lang'>,
): string {
    const labels = documentLabels(fm.lang);

    log('Injecting TOC wrapper...');
    htmlContent = injectTocWrapper(htmlContent);

    log('Rebuilding TOC from merged headings...');
    htmlContent = rebuildToc(htmlContent, fm.tocDepth);

    return placeFrontBlocks(injectCaptionIndexes(htmlContent, [
        fm.listOfTables  ? buildCaptionIndex(htmlContent, 'table',  labels.listOfTables)  : '',
        fm.listOfFigures ? buildCaptionIndex(htmlContent, 'figure', labels.listOfFigures) : '',
    ]));
}

// ── HTML processing pipeline ──────────────────────────────────────────────────

/**
 * Transforms preprocessed HTML (diagrams rendered, images inlined) into a fully
 * self-contained document ready for WeasyPrint: inlines fonts, injects the
 * cover page, icon fonts, page CSS and the TOC wrapper.
 *
 * The cover page and fallback fonts arrive as promises kicked off by the caller
 * before diagram rendering, so they don't add to the critical path on documents
 * that have both.
 */
export async function buildHtmlPipeline(
    htmlContent: string,
    htmlFile: string,
    stylesheetPath: string | null,
    fm: FrontmatterData,
    coverPromise: Promise<CoverPage | null>,
    fallbackFontsPromise: Promise<string>,
    deps?: Set<string>,
    now: Date = new Date(),
): Promise<string> {
    const { title, revisions, revisionsVisible,
            revision, header, footer, date, author, status, style,
            numberedHeadings, runningHeader,
            watermark, codeLineNumbers, classification,
            pageSize, margins, orientation, footerLogo } = fm;

    // Before anything else touches <head>: the document's own title and author,
    // which are what WeasyPrint writes into the PDF's /Title and /Author.
    htmlContent = injectDocumentMetadata(htmlContent, { title, author, keywords: fm.keywords, subject: fm.subject });
    htmlContent = injectCodeFontDefaults(htmlContent);

    log('Rendering draw.io diagrams (PNG)...');
    htmlContent = await renderDrawioDiagrams(htmlContent, path.dirname(htmlFile), 'png', deps);

    // Before the TOC is rebuilt, so the numbers flow into it automatically.
    if (numberedHeadings || hasAppendices(htmlContent)) {
        log('Numbering headings...');
        htmlContent = numberHeadings(htmlContent, { numbered: numberedHeadings, lang: fm.lang });
    }
    htmlContent = resolveNumberedRefs(htmlContent);

    log('Injecting logo elements...');
    htmlContent = await injectLogoElements(htmlContent, footerLogo, deps);

    const cover = await coverPromise;
    if (cover) {
        htmlContent = htmlContent.replace(
            /<body([^>]*)>/,
            (_match: string, attrs: string) => `<body${attrs}>\n${cover.html}`,
        );
        const hasTable = revisionsVisible > 0 && revisions?.length;
        log(`Cover page injected${hasTable ? ` (with ${Math.min(revisionsVisible, revisions!.length)} revision rows)` : ''}`);
    } else {
        log('No style specified, skipping cover page');
    }

    // Page chrome goes in before buildIconStyles() below, which scans the
    // document for icon classes — the classification label carries a Phosphor
    // shield, and a later injection would miss that scan and ship no glyph.
    const classificationHtml = classification ? buildClassificationHeader(classification) : '';
    if (watermark || classificationHtml) {
        log(`Injecting page chrome${watermark ? ` (watermark: ${watermark})` : ''}${classificationHtml ? ` (classification: ${classification})` : ''}...`);
        htmlContent = injectPageChrome(htmlContent, [
            watermark ? buildWatermark(watermark) : '',
            classificationHtml,
        ]);
    }

    if (codeLineNumbers) {
        htmlContent = addBodyClasses(htmlContent, ['code-line-numbers']);
    }

    log('Inlining remote stylesheets...');
    htmlContent = await inlineRemoteStylesheets(htmlContent);

    log('Inlining local stylesheet...');
    htmlContent = inlineLocalStylesheet(htmlContent, stylesheetPath, true, deps);

    log('Inlining alert icon colors...');
    htmlContent = applyInlineColorPasses(htmlContent, fm.pdfForms ? fm.lang : null);

    log('Injecting page CSS, cover CSS, fallback fonts, and icon fonts into <head>...');
    const footerDate          = revisions.at(-1)?.date ?? date;
    const pageCss            = buildPageCss({
        title, header, footer, date: footerDate, revision, status, author,
        runningHeader, classification: Boolean(classificationHtml),
        pageSize, margins, orientation, hasCover: Boolean(cover),
    });
    const fallbackFontStyles = await fallbackFontsPromise;
    const iconStyles         = await buildIconStyles(htmlContent);
    const headStyles = [
        buildThemeVarsCss(),
        buildPageMetricsCss(pageSize, margins, orientation),
        fallbackFontStyles,
        iconStyles,
        buildHljsStyleBlock(),
        cover ? `${pageCss}\n${cover.css}` : pageCss,
        buildUncontrolledCopyCss(fm.uncontrolledCopy, fm.lang, { pageSize, margins, orientation }, now),
        `<style>${MERMAID_CSS}</style>`,
        `<style>${GRAPHVIZ_CSS}</style>`,
        `<style>${INFOGRAPHIC_CSS}</style>`,
        `<style>${TASK_LIST_CSS}</style>`,
        `<style>${HEADING_ICON_CSS}</style>`,
        `<style>${EMOJI_CSS}</style>`,
        `<style>${TABLE_FIT_CSS}</style>`,
        hasFrontBlocks(htmlContent) ? `<style>${FRONT_BLOCKS_CSS}</style>` : '',
        fm.pdfForms ? `<style>${PDF_FORMS_CSS}</style>` : '',
        hasRedline(htmlContent) ? REDLINE_CSS : '',
        hasCodeTitles(htmlContent) ? `<style>${CODE_TITLE_CSS}</style>` : '',
        buildStepsCss(htmlContent, style),
        buildQrCss(htmlContent),
        buildReviewCss(htmlContent),
        buildPageRefCss(fm.lang),
        buildStyleOverrideCss(style),
    ].filter(Boolean).join('\n');

    htmlContent = htmlContent.replace('</head>', literal(`${headStyles}\n</head>`));

    return finishDocument(htmlContent, fm);
}

// ── HTML export pipeline ──────────────────────────────────────────────────────

/**
 * Lighter pipeline for --mode html: skips WeasyPrint-specific steps (page CSS,
 * running header/footer logos, fallback fonts) and injects a banner instead of
 * the full cover page. Expects preprocessed HTML (diagrams rendered, images
 * inlined by renderDiagramsAndImages).
 */
export async function buildHtmlExportPipeline(
    htmlContent: string,
    htmlFile: string,
    stylesheetPath: string | null,
    fm: FrontmatterData,
    deps?: Set<string>,
): Promise<string> {
    const { title, documentInfo, revisions, revisionsVisible, coverLogo, style,
            numberedHeadings, codeLineNumbers, copyButtons,
            classification, coverTitleColor } = fm;

    htmlContent = injectDocumentMetadata(htmlContent, { title, author: fm.author, keywords: fm.keywords, subject: fm.subject });

    log('Rendering draw.io diagrams (dual-theme SVG)...');
    htmlContent = await renderDrawioDiagrams(htmlContent, path.dirname(htmlFile), 'svg', deps);

    if (numberedHeadings || hasAppendices(htmlContent)) {
        log('Numbering headings...');
        htmlContent = numberHeadings(htmlContent, { numbered: numberedHeadings, lang: fm.lang });
    }
    htmlContent = resolveNumberedRefs(htmlContent);

    // Watermark and running headers are paged-media concepts with no meaning in
    // a continuously-scrolling HTML page, so only the classification carries over.
    const classificationHtml = classification ? buildClassificationHeader(classification) : '';
    if (classificationHtml) {
        htmlContent = injectPageChrome(htmlContent, [classificationHtml]);
    }

    log('Building HTML banner...');
    const banner = await buildHtmlBanner({
        title, documentInfo, revisions, revisionsVisible, style, coverLogo,
        baseDir: path.dirname(htmlFile), coverTitleColor, deps,
    });
    htmlContent = htmlContent.replace(/<body([^>]*)>/, (_, attrs) => `<body${attrs}>\n${banner}`);

    log('Inlining local stylesheet...');
    htmlContent = inlineLocalStylesheet(htmlContent, stylesheetPath, false, deps);

    log('Inlining alert icon colors...');
    htmlContent = applyInlineColorPasses(htmlContent);

    log('Injecting styles into <head>...');
    const iconStyles = await buildIconStyles(htmlContent);
    const wantsCopy  = documentWantsCopyButtons(htmlContent, copyButtons);
    const headStyles = [
        buildThemeVarsCss(),
        `<style>${HTML_BODY_CSS}</style>`,
        iconStyles,
        buildHljsStyleBlock(),
        `<style>${MERMAID_CSS}</style>`,
        `<style>${GRAPHVIZ_CSS}</style>`,
        `<style>${INFOGRAPHIC_CSS}</style>`,
        `<style>${TASK_LIST_CSS}</style>`,
        `<style>${HEADING_ICON_CSS}</style>`,
        `<style>${EMOJI_CSS}</style>`,
        `<style>${TABLE_FIT_CSS}</style>`,
        hasFrontBlocks(htmlContent) ? `<style>${FRONT_BLOCKS_CSS}</style>` : '',
        hasRedline(htmlContent) ? REDLINE_CSS : '',
        hasCodeTitles(htmlContent) ? `<style>${CODE_TITLE_CSS}</style>` : '',
        buildStepsCss(htmlContent, style, true),
        buildQrCss(htmlContent),
        buildReviewCss(htmlContent),
        `<style>${HTML_BANNER_CSS}</style>`,
        wantsCopy ? buildCopyButtonCss(copyAccentColor(style)) : '',
        buildStyleOverrideCss(style),
        // Last: dark-mode overrides must follow the style override so their
        // !important heading rule wins under prefers-color-scheme: dark.
        buildHtmlDarkModeCss(resolveStyleMainColor(style)),
    ].filter(Boolean).join('\n');
    htmlContent = htmlContent.replace('</head>', literal(`${headStyles}\n</head>`));

    // HTML export only: the buttons are built by this script, so the PDF —
    // which never runs it — has nothing to hide (copy-buttons.ts).
    if (wantsCopy) {
        log('Adding copy buttons to code blocks...');
        htmlContent = htmlContent.replace('</body>', literal(`${buildCopyButtonScript(copyButtons)}\n</body>`));
    }

    // Mark body so banner + layout CSS can scope to html-export context
    htmlContent = addBodyClasses(htmlContent, ['html-export', codeLineNumbers && 'code-line-numbers']);

    return finishDocument(htmlContent, fm);
}

// ── WeasyPrint export + cleanup ───────────────────────────────────────────────

/**
 * The command that hands a file to the OS's default viewer.
 *
 * Windows needs care: the old `cmd /c start "" <path>` re-parses its arguments
 * through the shell, so `&`, `^` and friends in a filename break it — and a
 * document called `Q1 & Q2.pdf` is an ordinary thing to have. PowerShell's
 * `-LiteralPath` takes the string as-is (no wildcard expansion either); single
 * quotes are escaped by doubling, which is PowerShell's own convention.
 *
 * Exported for testing — the platform branch is otherwise unreachable from the
 * machine running the suite.
 */
export function openCommand(platform: NodeJS.Platform, filePath: string): [string, string[]] {
    if (platform === 'win32') {
        const escaped = filePath.replace(/'/g, "''");
        return ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -LiteralPath '${escaped}'`]];
    }
    return platform === 'darwin' ? ['open', [filePath]] : ['xdg-open', [filePath]];
}

/** Hands a finished output — PDF or HTML — to the OS's default application. */
function openFile(filePath: string): void {
    const [cmd, args] = openCommand(process.platform, filePath);
    // The default app may be an Electron editor: keep it out of Node.js mode.
    spawn(cmd, args, { detached: true, stdio: 'ignore', env: nonNodeChildEnv() }).unref();
}

interface ExportOptions {
    weasyprintPath: string;
    htmlFile: string;
    pdfFile: string;
    dpi: number;
    pdfVariant: string | null;
    mode: string;
    startMs: number;
    open: boolean;
    /** The file to embed in the PDF, or null. */
    attachment: PdfAttachment | null;
    /** Whether the document carries fields to fill in (pdf-forms.ts). */
    forms: boolean;
}

async function runExport(htmlContent: string, opts: ExportOptions): Promise<void> {
    const { weasyprintPath, htmlFile, pdfFile, dpi, pdfVariant, mode, open, attachment, forms } = opts;

    // The processed document never needs to exist on disk: it is served from
    // memory, under the document's own directory so its relative asset
    // references still resolve. `--mode debug` additionally writes a copy for
    // the human to inspect — the only case that touches the filesystem.
    const servedName = `${path.basename(htmlFile).replace(/\.html$/, '')}_tmp.html`;

    if (mode === 'debug') {
        // The served name needs no disambiguation — memory is per-process — but
        // this one lands on a shared filesystem, so it keeps the pid suffix that
        // stops two concurrent debug exports of the same document colliding.
        const debugFile = path.join(path.dirname(htmlFile), `${servedName.replace(/\.html$/, '')}-${process.pid}.html`);
        writeFileAtomic(debugFile, htmlContent);
        log(`Temp file kept for inspection: ${debugFile}`);
    }

    // The proxy below guards the network; this guards the disk. A WeasyPrint
    // too old to restrict its schemes still exports, but a document that names
    // a `file:` URL is then reported — that is the one thing it could abuse.
    const restrictProtocols = await allowedProtocolsSupported(weasyprintPath);
    if (!restrictProtocols && /file:/i.test(htmlContent))
        log('WARNING: This WeasyPrint cannot restrict URL schemes (no --allowed-protocols), and the document ' +
            'mentions a file: URL — a file:// reference can embed a local file in the PDF. Update WeasyPrint.');

    const relationship = attachment !== null && await weasyprintSupports(weasyprintPath, '--attachment-relationship');

    const { server, urlFor, proxyUrl } = await startServer(htmlFile, {
        files:       { [servedName]: htmlContent },
        attachments: attachment ? { [attachment.name]: attachment.content } : {},
    });
    try {
        // The server doubles as WeasyPrint's proxy, so anything the pipeline
        // left un-inlined is fetched under the same guard as everything else.
        await exportPdf(weasyprintPath, urlFor(servedName), pdfFile, dpi, pdfVariant, proxyUrl, restrictProtocols, {
            attachment: attachment && { url: urlFor(attachment.name), relationship },
            forms,
        });
        const elapsedS = ((Date.now() - opts.startMs) / 1000).toFixed(1);
        logResult(`${summarizePdf(pdfFile)} in ${elapsedS} s`);
        if (open) openFile(pdfFile);
    } finally {
        server.close();
        log('=== Export finished ===');
    }
}

// ── Main ──────────────────────────────────────────────────────────────────────

/**
 * The block of `Key : value` lines a run opens with.
 *
 * Eighteen `log()` calls that only read what `main()` had already resolved, so
 * they were eighteen lines of `main()` that could never do anything else. Out
 * here they are also a single place to add a field to.
 */
function logStartupSummary(o: {
    inputFile: string;
    markdownFile: string | null;
    modes: string[];
    stylesheetLabel: string;
    fm: FrontmatterData;
    themeName: string;
    /** null when the run produces no PDF, so the line is omitted. */
    dpi: number | null;
    /** null for an ordinary PDF, so the line is omitted. */
    pdfVariant: string | null;
}): void {
    const { fm } = o;
    log('=== Export started ===');
    log(`Version    : platen-markdown-export v${APP_VERSION}`);
    log(`Input      : ${o.inputFile}`);
    log(`Mode       : ${o.modes.length ? o.modes.join(', ') : 'none (dry-run)'}`);
    log(`Markdown   : ${o.markdownFile}`);
    log(`Stylesheet : ${o.stylesheetLabel}`);
    log(`Title      : ${fm.title || 'not found'}`);
    log(`Revision   : ${fm.revision ?? 'not found'}`);
    log(`Revisions  : ${fm.revisions?.length ?? 0} entries`);
    log(`Author     : ${fm.author ?? 'not found'}`);
    log(`Status     : ${fm.status ?? 'not found'}`);
    log(`Date       : ${fm.date ?? 'not found'}`);
    log(`Header     : ${fm.header ?? 'default'}`);
    log(`Footer     : ${fm.footer ?? 'default'}`);
    log(`Lang       : ${fm.lang}`);
    if (fm.audience !== null) log(`Audience   : ${fm.audience}`);
    log(`Theme      : ${o.themeName}`);
    log(`Style      : ${fm.style !== null ? JSON.stringify(fm.style) : 'none'}`);
    if (o.dpi !== null) log(`DPI        : ${o.dpi}`);
    if (o.pdfVariant !== null) log(`PDF Variant: ${o.pdfVariant}`);
}

/**
 * What `--dry-run` does: check, report, write nothing.
 *
 * Everything before this in `main()` is already validation — the theme loaded,
 * the colour keys parsed, the output paths resolved, WeasyPrint located. What is
 * left is the half a dry run has to do for itself: render the markdown, because
 * resolving the includes is what makes an unresolved `[!include]` visible, and
 * scan the result for local images, because that is the other problem people
 * actually hit. Neither costs a diagram render, a network fetch or a byte on
 * disk, which is the whole point.
 */
async function reportDryRun(o: {
    isMarkdownInput: boolean;
    inputFile: string;
    htmlFile: string;
    markdownFile: string | null;
    fm: FrontmatterData;
    /** The text to render: the document's, or its redline. */
    renderSource: string | undefined;
    redline: Redline | null;
    modes: string[];
    htmlOutputFile: string | null;
    pdfOutputFile: string | null;
}): Promise<void> {
    log('Dry run     : nothing will be rendered or written');

    if (o.isMarkdownInput && o.markdownFile) {
        // No dependency accumulator: a dry run reports nothing to watch.
        const rendered = await convertMarkdownToHtml(o.inputFile, o.renderSource, o.fm, undefined, { audience: o.redline?.audience });
        checkLocalImages(rendered, o.htmlFile);
        checkCallouts(rendered);
        // The export says this as it numbers the references; a dry run that kept
        // quiet would pass `--strict` on a document whose export fails it.
        for (const { message } of findRefProblems(applyCaptions(rendered, o.fm.lang), { diagramsPending: true }))
            log(`WARNING: ${message}`);

        // The external binary a Mermaid document needs, checked the way
        // WeasyPrint already is for a pdf mode — by asking whether it is there,
        // not by running it. Playwright pins its browser to the package
        // version, so an ordinary `playwright` upgrade orphans a working
        // install and the next export dies partway through. Nothing else can
        // catch that: every CI job installs the browser fresh, so none of them
        // ever has an existing one to invalidate.
        if (hasMermaidPlaceholders(rendered)) {
            // The reason, not just the fact: a missing playwright package and a
            // missing Chromium binary need different commands to fix.
            const reason = await mermaidUnavailableReason();
            if (reason) throw new ExitError(reason, 4);
        }
    }

    if (o.modes.length === 0) log('Would export: nothing — no Mode set');
    else                      log(`Would export: ${o.modes.join(', ')}`);

    for (const out of [o.htmlOutputFile, o.pdfOutputFile])
        if (out) log(`Would write : ${out}${fs.existsSync(out) ? ' (overwriting)' : ''}`);

    logResult(`✔ Dry run OK — ${o.modes.length ? o.modes.join(', ') : 'no mode set'}`);
}

/**
 * What `--lint` does: render the Markdown, check its structure, report.
 *
 * The render is the one a dry run does, so an unresolved include or an unknown
 * `{{placeholder}}` is reported on the way, and nothing here draws a diagram,
 * fetches anything or writes a byte. Captions are applied first because the
 * table rule looks for them. An HTML input is linted as it stands.
 *
 * Each finding goes out as a warning, so it shows under `--quiet` and
 * `--strict` turns any of them into exit 6.
 */
async function reportLint(o: {
    isMarkdownInput: boolean;
    inputFile: string;
    htmlFile: string;
    fm: FrontmatterData;
    source: SourceDocument | null;
    skip: ReadonlySet<LintRule>;
    now: Date;
    json: boolean;
}): Promise<void> {
    // The same two messages `validate` gives an export, which this path stops short of.
    if (!fs.existsSync(o.isMarkdownInput ? o.inputFile : o.htmlFile))
        throw new ExitError(`${o.isMarkdownInput ? 'Markdown' : 'HTML'} file not found: ${o.isMarkdownInput ? o.inputFile : o.htmlFile}`, 3);

    const rendered = o.isMarkdownInput
        ? applyCaptions(await convertMarkdownToHtml(o.inputFile, o.source?.content, o.fm, undefined,
            { sourceLines: true }), o.fm.lang)
        : markHtmlLines(fs.readFileSync(o.htmlFile, 'utf8'));
    // The table of contents as the export will leave it, not as it was typed:
    // an export rebuilds the list from the headings, so an entry that went
    // stale when a heading was renamed is not a broken link in any output.
    const html = rebuildToc(injectTocWrapper(resolveNumberedRefs(rendered)), o.fm.tocDepth);
    // A reference to an anchor that does not exist is the `broken-anchor` rule's.
    for (const { kind, message } of findRefProblems(rendered, { diagramsPending: true }))
        if (kind !== 'missing') log(`WARNING: ${message}`);

    const findings = [...reviewLintFindings(o.fm.reviewDate, o.now, o.skip), ...lintRenderedHtml(html, o.skip)];
    for (const f of findings) log(`WARNING: lint(${f.rule}): ${f.message}`);
    if (o.json) {
        logResult(JSON.stringify({ file: path.resolve(o.inputFile), findings }, null, 2));
        return;
    }
    logResult(findings.length
        ? `✖ Lint: ${findings.length} finding${findings.length === 1 ? '' : 's'} in ${path.basename(o.inputFile)}`
        : `✔ Lint: no findings in ${path.basename(o.inputFile)}`);
}

/**
 * One export.
 *
 * @param opts.inWatch Set by the watch loop for each re-run, so `--watch` does
 *                     not recurse into itself and the environment warnings are
 *                     printed once rather than on every change.
 * @param opts.argv    Arguments to parse, without the node/script prefix.
 *                     Defaults to the real process arguments; passed explicitly
 *                     by the watch loop (so a re-run keeps the flags it started
 *                     with) and by tests (so one export can be driven in-process
 *                     rather than only through a spawned CLI).
 * @param opts.now     The clock for everything that depends on today's date.
 *                     Defaults to the real one; a test passes its own.
 * @returns What the run wrote back to the source document (or null), and every
 *          file it read besides the document itself. `--watch` uses the first to
 *          recognise its own write and the second to know what to watch.
 */
export async function main(opts: { inWatch?: boolean; argv?: string[]; now?: Date } = {}): Promise<ExportResult> {
    const now = opts.now ?? new Date();
    const { inputFile, batch, stylesheetPath: cliStylesheet, theme: cliTheme, mode: cliMode, output: cliOutput, dpi: cliDpi, pdfVariant: cliPdfVariant, infographicIcons: cliInfographicIcons, quiet, open, noBump, release, tag, noRevisionBump, setup, checkSetup, json, watch, dryRun, clearCache: clearCacheFlag, strict, inspect, previewCover, remoteImages, releaseNote, themePaths, lint, lintSkip, diff, audience: cliAudience, outputPattern: cliPattern, profile: profileName } = parseArgs(opts.argv);
    // `--lint --json` is read by a program: stdout carries the document and nothing else.
    setQuiet(quiet || (lint && json));
    // Per run, so a --watch loop judges each export on its own rather than
    // failing every export after the first one that warned.
    resetWarnings();
    // Likewise per run. The in-memory CSS import map is a within-export
    // deduplicator, not a cache with a lifetime — and `--watch` re-enters this
    // function in the same process, so left alone it carried REJECTED promises
    // between exports and replayed one transient failure forever.
    clearCssImportCache();

    // Raised while reading env vars at module load, before the logger knew
    // whether to be quiet — surfaced here so they read like any other warning.
    if (!opts.inWatch) for (const w of CONFIG_WARNINGS) log(w);

    // `--setup`, `--check-setup` and `--clear-cache` read no document — see commands.ts.
    const command = standaloneCommand({ setup, checkSetup, json, clearCache: clearCacheFlag });
    if (command) { await command(); return NOTHING_EXPORTED; }

    // Several documents, or a folder: each is exported by a run of its own that
    // comes back through here with one document (see batch.ts).
    if (batch) {
        await runBatch(batch, { strict, verb: lint || dryRun ? 'checked' : 'exported' });
        return NOTHING_EXPORTED;
    }

    // `--preview-cover` builds the cover from the editor's unsaved text, which
    // arrives on stdin, and prints it as JSON. It opens no source handle and
    // writes nothing: the document on disk may be older than what is on screen.
    // Progress is silenced so stdout carries only the JSON; warnings and
    // notices still reach stderr, where the extension logs them.
    if (previewCover) {
        setQuiet(true);
        const cover = await buildPreviewCover({
            file: inputFile, source: fs.readFileSync(0, 'utf8'),
            forcedTheme: cliTheme, themePaths, remoteImages,
        });
        logResult(JSON.stringify(cover));
        return NOTHING_EXPORTED;
    }

    // `--watch` drives repeated calls back into this function with `inWatch`
    // set, so everything below runs per change exactly as a single export does.
    if (watch && !opts.inWatch) { await watchDocument(inputFile, opts.argv); return NOTHING_EXPORTED; }

    // ── Resolve files ─────────────────────────────────────────────────────────

    // Path resolution only — the Markdown → HTML conversion itself is deferred
    // until after the mode check below.
    //
    // That conversion resolves includes, runs markdown-it over the whole
    // document and inlines the KaTeX stylesheet; it used to run here, seventy
    // lines before `main()` discovers there is no `Mode` set and returns having
    // done nothing. With the VS Code extension exporting on save, that render
    // ran on every save of every .md in the workspace — READMEs and scratch
    // notes included — and was thrown away every time.
    const { isMarkdownInput, htmlFile, markdownFile } = resolveInputPaths(inputFile);

    // ── Frontmatter ───────────────────────────────────────────────────────────

    // The source write-back (source-writeback.ts) reads the document once and
    // hands back the text to render, stamped with today's revision date. Nothing
    // reaches the file until an output has landed: a run that dies on a missing
    // asset, or never exports because `Mode` is unset, leaves it as it found it.
    // `--no-bump` opens it read-only.
    //
    // Cutting a release is a deliberate act, so it takes a deliberate flag, and
    // `Status: Released` still guards it: the status is the document declaring
    // it is final, the flag is you saying cut it now. The handle checks both
    // here, before the export, and warns when there is nothing to release.
    //
    // The `existsSync` guard is what lets a missing document reach `validate`
    // below and exit 3 ("Markdown file not found") instead of dying here on a
    // raw ENOENT with the generic exit 1.
    const source = markdownFile && fs.existsSync(markdownFile)
        // A redline is a picture of the document, never an edit of it: `--diff`
        // opens it read-only, exactly as `--no-bump` does.
        // `--lint` writes nothing either, and its lines are those of the file on disk.
        ? openSourceDocument(markdownFile, { writes: !noBump && diff === null && !lint, release, note: releaseNote })
        : null;

    if (noRevisionBump)
        log('Note: --no-revision-bump does nothing now — only --release cuts a release');
    // With no source handle there is nothing to release, and the handle is what
    // reports that for a Markdown input. Still one warning, so `--strict` judges
    // an HTML input given --release the way it always did.
    if (release && !noBump && !source)
        log('WARNING: --release given, but there is no Markdown source document — nothing to release.');

    // `frontmatterDefaults` from the config files beside and above the document
    // fill in what it does not set itself — see projectconfig.ts.
    const documentDir = path.dirname(path.resolve(markdownFile ?? inputFile));
    const defaults = discoveredFrontmatterDefaults(documentDir);
    const profile = profileName === null ? null : resolveProfile(profileName, documentDir);
    if (profile) log(`Profile    : ${profile.name} from ${profile.file}`);
    const documentFm = markdownFile || !profile
        ? extractFrontmatter(markdownFile, source?.content, defaults.values, profile?.overrides)
        // An HTML input has no frontmatter, so the profile's is all there is.
        : extractFrontmatter(inputFile, '', {}, profile.overrides);
    const fm: FrontmatterData = { ...documentFm, audience: cliAudience ?? documentFm.audience };
    logDefaultsUsed(defaults, markdownFile, source?.content);
    // Only what `main()` itself still reads: `logStartupSummary` takes the whole
    // frontmatter, so the fields that existed purely to be printed went with it.
    const { revision, theme, style, logo } = fm;

    // `--inspect` answers questions ABOUT the document and stops. It sits here,
    // after the frontmatter is parsed and before the theme is loaded, because
    // everything below writes, renders or resolves assets and none of that is
    // wanted — a caller asking what a document says must not be able to change
    // it. The source handle is open but no output lands on this path, so it never writes.
    if (inspect) {
        // Counting review marks reads the included documents, and their progress
        // lines must not end up in the JSON on stdout.
        setQuiet(true);
        const reviewMarks = markdownFile && source ? countReviewMarks(markdownFile, source.content, fm.audience) : 0;
        logResult(JSON.stringify(describeDocument(fm, markdownFile, now, reviewMarks), null, 2));
        return NOTHING_EXPORTED;
    }

    if (!isMarkdownInput && fm.audience)
        log('WARNING: An HTML input is exported as it stands: an audience only decides about blocks in Markdown');

    // `--lint` is the same kind of question and stops in the same place, for
    // the same reason: it needs the document's text and nothing a theme decides.
    if (lint) {
        await reportLint({ isMarkdownInput, inputFile, htmlFile, fm, source, skip: new Set(lintSkip), now, json });
        assertNoWarnings(strict, false);
        return NOTHING_EXPORTED;
    }

    // Re-resolved from the DOCUMENT's directory, now that one is known.
    //
    // `parseArgs` could only walk up from the working directory, which is
    // wherever the command was run — not necessarily anywhere near the document.
    // A project config beside the document is the one that should decide its
    // theme, so it gets the final say. Flags and the environment still win, and
    // `setThemeRoots` de-duplicates, so this is additive rather than a reset.
    setThemeRoots(resolveThemeRoots(themePaths, process.env,
                                    path.dirname(path.resolve(markdownFile ?? inputFile))));

    // ── Theme (brand package) ───────────────────────────────────────────────────
    const activeTheme = setActiveTheme(resolveThemeName(cliTheme, theme));

    // Overlay the chosen named style's typography/background onto the theme
    // before any CSS is built (these are baked into @page rules, so a late
    // override can't reach them). No-op for custom styles and single-style themes.
    applyStyleOverrides(style);

    // Brand mark override (`Logo:` frontmatter), applied before the cover build
    // reads theme.logo/logoWhite. Independent of the style above by design.
    applyLogoOverride(logo);

    // Colour keys need the active theme (a palette name resolves against it) but
    // nothing else, so they are checked here — before the plan, before any
    // rendering. Same reasoning as `resolveExportPlan` resolving output paths up
    // front: a typo should cost a second, not a full export.
    validateDocumentColors(fm);

    const audienceMark = sameAudience(fm.audience, fm.documentAudience) ? null : fm.audience;
    // `--output` names the file itself, so a pattern under it is not even read.
    const pattern = cliOutput ? null
        : cliPattern ?? (fm.outputPattern === null ? null : parseOutputPattern(fm.outputPattern, 'Output Pattern'));
    const fromProfile = (key: string, flag: unknown): boolean =>
        flag === null && Object.keys(profile?.overrides ?? {}).some(k => k.toLowerCase() === key);

    // Everything from here to the output paths is decision-making with no I/O,
    // so it lives in plan.ts where it can be tested on its own.
    const ordinaryPlan = resolveExportPlan({
        inputFile, htmlFile, revision,
        audienceMark,
        patternName: pattern && patternNameFor(pattern, fm, htmlFile, profile, audienceMark, {
            audience: fromProfile('audience', cliAudience), pattern: fromProfile('output pattern', cliPattern) }),
        cliTheme, fmTheme: theme,
        cliStylesheet, themeStylesheetFile: activeTheme.stylesheetFile,
        cliMode, fmMode: fm.mode,
        cliOutput, cliDpi, cliPdfVariant, fmPdfVariant: fm.pdfVariant, cliInfographicIcons,
    });
    // A redline goes beside the ordinary output under a name of its own, so it
    // cannot replace the document it is a picture of. `--output` names the file
    // to write, and is taken at its word.
    const plan: ExportPlan = diff === null || cliOutput ? ordinaryPlan : {
        ...ordinaryPlan,
        htmlOutputFile: ordinaryPlan.htmlOutputFile && redlineOutputPath(ordinaryPlan.htmlOutputFile),
        pdfOutputFile:  ordinaryPlan.pdfOutputFile  && redlineOutputPath(ordinaryPlan.pdfOutputFile),
    };
    // Only the fields `main()` still reads for itself — the rest of the plan
    // travels to `executeExport` whole.
    const { stylesheetPath, stylesheetLabel, modes, hasPdf, dpi, pdfVariant,
            htmlOutputFile, pdfOutputFile } = plan;

    // CLI mode values are validated in parseArgs, so anything unknown here came
    // from the Mode frontmatter field — warn instead of silently no-oping.
    if (plan.unknownModes.length)
        log(`WARNING: Ignoring unknown Mode value(s) in frontmatter: ${plan.unknownModes.join(', ')} (valid: pdf, html, debug)`);

    // ── Startup summary ───────────────────────────────────────────────────────

    const weasyprintPath = hasPdf ? findWeasyprint() : null;

    logStartupSummary({ inputFile, markdownFile, modes, stylesheetLabel, fm,
                        themeName: activeTheme.name, dpi: hasPdf ? dpi : null,
                        pdfVariant: hasPdf ? pdfVariant : null });

    validate(weasyprintPath, isMarkdownInput ? null : htmlFile, markdownFile, stylesheetPath, !hasPdf);

    // Before the export, not after it: a tag that cannot be made should not be
    // news at the end of a long render, with the release already cut.
    let releaseTag: ReleaseTag | null = null;
    if (tag) {
        if (modes.length === 0)
            throw new ExitError('Error: --tag has nothing to tag: the document sets no Mode, so nothing is exported\n', 2);
        releaseTag = prepareReleaseTag({ file: markdownFile, revision, releasing: source?.releasing ?? null });
        if (dryRun) log(`Would tag  : ${releaseTag.tag}, on a commit of ${path.basename(releaseTag.file)} alone`);
    }

    // After `validate`, so a missing document is reported as that; before the
    // dry run, so a ref that cannot be read fails there too. The comparison
    // needs the Markdown: an HTML input has no earlier revision to read it from.
    let redline: Redline | null = null;
    if (diff !== null) {
        if (!markdownFile || !source)
            throw new ExitError('Error: --diff needs a Markdown document to compare\n', 2);
        redline = buildRedline(source.content, diff, markdownFile, fm.lang, undefined, fm.audience);
        const { added, removed, changed } = redline.stats;
        log(`Redline    : ${added} added, ${removed} removed, ${changed} changed, against ${redline.comparedWith}`);
        if (added + removed + changed === 0)
            log(`Note: nothing differs from ${redline.comparedWith}; the redline shows no marks`);
    }
    const renderSource = redline?.source ?? source?.content;

    // Only a run that renders the document, so a save of a file with no Mode
    // stays quiet. `--lint` reports the same thing as a finding of its own.
    if (dryRun || modes.length)
        for (const warning of reviewDateWarnings(fm.reviewDate, now)) log(warning);

    // Everything above is validation: the theme loaded, the style and colour keys
    // parsed, the output paths resolved, the assets and WeasyPrint checked. A
    // dry run is exactly that work and then a report — the point being that a
    // document with `Mode:` set had no way to be checked without also producing a
    // file, since `--mode ''` and `--mode none` are both usage errors.
    //
    // It stops before any output lands, so the source write-back never writes and
    // the source document is left byte-for-byte as it was found.
    if (dryRun) {
        await reportDryRun({
            isMarkdownInput, inputFile, htmlFile, markdownFile, fm,
            renderSource, redline, modes, htmlOutputFile, pdfOutputFile,
        });
        assertNoWarnings(strict);
        log('=== Export finished ===');
        return NOTHING_EXPORTED;
    }

    if (modes.length === 0) {
        log('Mode not set — nothing to do');
        log('=== Export finished ===');
        return NOTHING_EXPORTED;
    }

    return executeExport({
        inputFile, htmlFile, markdownFile, isMarkdownInput, fm, source, renderSource, redline,
        stylesheetPath, plan, weasyprintPath, open, strict, now,
        releaseTag: releaseTag && { ...releaseTag, note: releaseNote },
    });
}

/** Everything {@link executeExport} needs, once `main()` has finished deciding. */
interface ExecuteOptions {
    inputFile: string;
    htmlFile: string;
    markdownFile: string | null;
    isMarkdownInput: boolean;
    fm: FrontmatterData;
    /** The source write-back, or null for an HTML input (and a missing document). */
    source: SourceDocument | null;
    /**
     * The text to render when it is not the source document's own: the redline
     * of a `--diff` run. Absent, the source's content is rendered.
     */
    renderSource?: string;
    redline?: Redline | null;
    stylesheetPath: string | null;
    plan: ExportPlan;
    /** Non-null whenever the plan includes a PDF mode. */
    weasyprintPath: string | null;
    open: boolean;
    strict: boolean;
    /** The clock for the dates the export itself writes. Default: now. */
    now?: Date;
    /** `--tag`: the tag to make once every output has landed, checked beforehand. */
    releaseTag?: (ReleaseTag & { note: string | null }) | null;
}

/**
 * Whether diagrams should strip emoji before embedding — decided once per
 * export, not once per diagram.
 *
 * False (skip stripping, the fast path) whenever there is no reason to pay
 * for a probe: no PDF pipeline in play — a real browser renders colour emoji
 * fine on its own, so an HTML-only export never needs to ask — or no
 * Mermaid/Graphviz diagram in the document at all, so there is nothing that
 * could contain one. `checkSupport` (in practice `colorEmojiRenderingSupported`
 * from weasyprint.ts, which launches the real binary) is called in the one
 * remaining case, and only there — that is what keeps this off the critical
 * path for the overwhelming majority of documents, which have no diagram.
 *
 * `checkSupport` is injected so this branch logic is testable without
 * launching anything.
 */
export async function shouldStripDiagramEmoji(
    hasPdf: boolean,
    weasyprintPath: string | null,
    hasDiagram: boolean,
    checkSupport: (weasyprintPath: string) => Promise<boolean>,
): Promise<boolean> {
    if (!hasPdf || !weasyprintPath || !hasDiagram) return false;
    return !(await checkSupport(weasyprintPath));
}

/**
 * The doing half of an export: render once, write each requested output, then
 * commit the deferred source edits.
 *
 * Split from `main()` for the same reason `plan.ts` and `watch.ts` were. What is
 * left above this line is parsing, resolution and validation — all of it already
 * reachable from a test. This part was not: it sat at the bottom of a 264-line
 * function behind a `parseArgs` call, so the rules that live here could only be
 * exercised by driving a whole CLI run, and the subtlest of them had no direct
 * coverage at all:
 *
 *  - the shared render happens ONCE even when both modes are requested;
 *  - the source stamp is earned by the FIRST output that lands, so a WeasyPrint
 *    failure in `--mode pdf,html` cannot leave the exported HTML and its own
 *    source disagreeing about the document's date;
 *  - the revision *bump* waits for EVERY output, so both artifacts carry the
 *    same pre-bump revision;
 *  - `--strict` is judged after the output is written, never instead of it.
 *
 * Exported for testing.
 */
export async function executeExport(o: ExecuteOptions): Promise<ExportResult> {
    const { inputFile, htmlFile, isMarkdownInput, fm, source,
            stylesheetPath, plan, weasyprintPath, open, strict } = o;
    const { hasPdf, hasHtml, pdfMode, dpi, pdfVariant, htmlOutputFile, pdfOutputFile } = plan;
    const { title, style } = fm;

    const startMs = Date.now();

    // Every file this export reads besides the document itself: includes, local
    // images, draw.io sources, the stylesheet. `--watch` subscribes to them, so
    // editing a chapter re-exports the book it belongs to.
    const dependencies = new Set<string>();
    if (stylesheetPath) dependencies.add(path.resolve(stylesheetPath));
    if (fm.variablesFile) dependencies.add(fm.variablesFile);

    // Kick off cover page and fallback font fetch (PDF only) before the heavy
    // diagram work — neither needs the HTML content, so they overlap with
    // Mermaid rendering (1–3 s) instead of extending the critical path.
    let coverPromise:         Promise<CoverPage | null> = Promise.resolve(null);
    let fallbackFontsPromise: Promise<string>           = Promise.resolve('');
    if (hasPdf) {
        // `Cover Page: false` suppresses the cover while leaving `Style` in
        // place, so the document keeps its brand colours — omitting `Style`
        // would drop those too.
        if (!fm.coverPage) {
            log('Cover page suppressed (Cover Page: false)');
        } else {
            log('Building cover page + fetching fallback fonts...');
            coverPromise = buildCoverPage({
                title, documentInfo: fm.documentInfo, revisions: fm.revisions,
                revisionsVisible: fm.revisionsVisible, coverLogo: fm.coverLogo,
                style, baseDir: path.dirname(htmlFile),
                coverSlogan: fm.coverSlogan, coverAddress: fm.coverAddress,
                coverFooterLogo: fm.coverFooterLogo, coverTitleColor: fm.coverTitleColor,
                deps: dependencies,
            });
        }
        fallbackFontsPromise = buildFallbackFontStyles();
    }

    // Deferred from "Resolve files" above: a run with no mode set has already
    // returned by now, so it never pays for a render it would throw away.
    // Started after the cover/font promises so it overlaps them.
    if (isMarkdownInput) log(`Converting Markdown → HTML: ${path.basename(inputFile)}`);
    // The content and frontmatter are handed over rather than re-read: they were
    // computed above, and this is the only reason the document had to be read
    // three times per export.
    const rawHtmlContent = isMarkdownInput
        ? await convertMarkdownToHtml(inputFile, o.renderSource ?? source?.content, fm, dependencies, { audience: o.redline?.audience })
        : null;

    const preRenderContent = rawHtmlContent ?? fs.readFileSync(htmlFile, 'utf8');
    const hasDiagram = hasMermaidPlaceholders(preRenderContent)
        || hasGraphvizPlaceholders(preRenderContent)
        || hasInfographicPlaceholders(preRenderContent);
    const stripDiagramEmoji = await shouldStripDiagramEmoji(
        hasPdf, weasyprintPath, hasDiagram,
        async wpPath => {
            log('Checking whether WeasyPrint can render colour emoji...');
            return colorEmojiRenderingSupported(wpPath);
        },
    );

    // Heavy transformations shared by both output modes run exactly once.
    const htmlContent = await renderDiagramsAndImages(
        preRenderContent,
        htmlFile,
        { pageSize: fm.pageSize, margins: fm.margins, orientation: fm.orientation },
        dependencies,
        { stripDiagramEmoji, infographicIcons: plan.infographicIcons, lang: fm.lang },
    );

    // ── HTML export (no WeasyPrint) ───────────────────────────────────────────

    if (hasHtml) {
        const outputFile = htmlOutputFile!;
        if (fs.existsSync(outputFile))
            log(`Overwriting existing output: ${path.basename(outputFile)}`);
        log(`Output     : ${outputFile}`);

        const processed = await buildHtmlExportPipeline(htmlContent, htmlFile, stylesheetPath, fm, dependencies);
        writeFileAtomic(outputFile, processed);
        const sizeKb = (Buffer.byteLength(processed, 'utf8') / 1024).toFixed(0);
        const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
        logResult(`✔ ${path.basename(outputFile)} — ${sizeKb} KB in ${elapsed} s`);

        // The stamp is earned by the FIRST output that lands, not by the last.
        // This file already carries today's revision date; deferring the source
        // write until after the PDF meant that in `--mode pdf,html` a WeasyPrint
        // failure left an exported document and its own source disagreeing about
        // the document's date. The release still waits for every output, so both
        // artifacts carry the same pre-release revision.
        source?.outputLanded();

        if (open) openFile(outputFile);
    }

    // ── PDF pipeline → WeasyPrint ─────────────────────────────────────────────

    if (hasPdf) {
        const outputFile = pdfOutputFile!;
        if (fs.existsSync(outputFile))
            log(`Overwriting existing output: ${path.basename(outputFile)}`);
        log(`Output     : ${outputFile}`);

        // What the document asks of the PDF and this WeasyPrint, or this PDF
        // variant, cannot do is a warning and a PDF without it.
        const supports = (flag: string): Promise<boolean> => weasyprintSupports(weasyprintPath!, flag);
        let attachment: PdfAttachment | null = null;
        if (fm.attachSource && source && o.markdownFile) {
            const problem = await attachSourceProblem(pdfVariant, supports);
            if (problem) log(problem);
            // Filtering the source means cutting its blocks out of the file as
            // written. A marker a variable holds is not in it to be found.
            else if (Object.values(fm.variables).some(value => hasMarkerLine(String(value))))
                log('WARNING: Attach Source: the source is not attached, because a variable holds an audience marker '
                    + 'and the file cannot be filtered for an audience that way');
            else {
                // As this export shows it: what its audience may not read on a
                // page is not handed over as an attachment either, and neither
                // is a typed table of contents that names it.
                attachment = sourceAttachment(o.markdownFile, sourceForAudience(source.content, fm.audience,
                    path.basename(o.markdownFile), tocHeadings(htmlContent, fm.tocDepth)));
                log(`Attaching the source: ${attachment.name}`);
            }
        }

        // Decided before the document is finished: without a form it needs the
        // static checkboxes, not fields nobody can use.
        const formsProblem = fm.pdfForms ? await pdfFormsProblem(pdfVariant, supports) : null;
        if (formsProblem) log(formsProblem);
        const pdfFm = { ...fm, pdfForms: fm.pdfForms && !formsProblem };

        const processed = await buildHtmlPipeline(htmlContent, htmlFile, stylesheetPath, pdfFm, coverPromise, fallbackFontsPromise, dependencies, o.now);
        const forms = pdfFm.pdfForms && hasFormFields(processed);
        if (pdfFm.pdfForms && !forms) log('PDF Forms: the document has nothing to fill in');
        await runExport(processed, { weasyprintPath: weasyprintPath!, htmlFile, pdfFile: outputFile, dpi, pdfVariant, mode: pdfMode, startMs, open, attachment, forms });
    }

    // Between the date stamp and the release: this is the one moment the file on
    // disk is the released revision, the text the outputs were made from. A run
    // `--strict` refuses is not a release worth a tag, and stops here, before the
    // document moves on to the next revision.
    if (o.releaseTag && source) {
        source.outputLanded();
        assertNoWarnings(strict);
        commitAndTag(o.releaseTag, source.content, o.releaseTag.note);
    }

    // Every output is on disk: the stamp if no output earned it yet, then the
    // release, if one was asked for.
    source?.allOutputsLanded();
    if (!hasPdf) log('=== Export finished ===');   // runExport logs it for a PDF
    assertNoWarnings(strict);
    // `--watch` compares what was written with the file, to tell its own
    // writes apart from a real edit.
    return { sourceWritten: source?.written ?? null, dependencies: [...dependencies] };
}

/**
 * What `--inspect` prints: the document as the exporter understands it.
 *
 * A read-only question-answering surface, added because tooling has to know
 * things about a document *before* acting on it — the VS Code extension asks
 * whether the revision it is about to release already carries a note, and only
 * prompts when it does not. Without this the editor would need its own YAML
 * reader, which is a second answer to "what does this document say" living one
 * refactor away from disagreeing with the first.
 *
 * Deliberately the resolved view, not the raw YAML: `Mode: pdf, html` comes back
 * normalised, the revision follows `resolveRevision`'s precedence, and `released`
 * applies `isReleasedStatus` (so `Vrijgegeven` counts). A caller reading the file
 * itself would have to re-implement all three.
 */
/**
 * Says which defaults an export actually used, and from which file.
 *
 * A Theme that appears from nowhere is the one confusing thing about defaults,
 * so the log names its source. Keys the document sets itself are left out: the
 * default lost and played no part.
 */
function logDefaultsUsed(defaults: FrontmatterDefaults, markdownFile: string | null, source?: string): void {
    if (!markdownFile || !Object.keys(defaults.values).length) return;
    // A missing document is `validate`'s to report, with exit 3.
    if (source === undefined && !fs.existsSync(markdownFile)) return;
    const own = new Set(Object.keys(frontMatter(source ?? fs.readFileSync(markdownFile, 'utf8')).attributes as object)
        .map(k => k.toLowerCase()));
    const byFile = new Map<string, string[]>();
    for (const [key, file] of Object.entries(defaults.sources)) {
        if (own.has(key.toLowerCase()) && key.toLowerCase() !== 'variables') continue;
        byFile.set(file, [...(byFile.get(file) ?? []), key]);
    }
    for (const [file, keys] of byFile) log(`Frontmatter defaults from ${file}: ${keys.join(', ')}`);
}

/**
 * The name `pattern` gives this document's output.
 *
 * An audience other than the document's own is added when the pattern does not
 * tell it apart, or an internal export would replace the customer's. A profile
 * that sets both the audience and the pattern has named that export itself, and
 * so has a pattern with `{profile}` when the audience is the profile's.
 */
function patternNameFor(
    pattern: OutputPattern,
    fm: FrontmatterData,
    htmlFile: string,
    profile: Profile | null,
    audienceMark: string | null,
    fromProfile: { audience: boolean; pattern: boolean },
): string {
    const says = (token: string): boolean => pattern.parts.some(p => 'token' in p && p.token === token);
    const told = says('audience') || (fromProfile.audience && (fromProfile.pattern || says('profile')));
    return outputNameFrom(pattern, {
        name: baseNameOf(htmlFile), title: fm.title, revision: fm.revision, status: fm.status,
        date: fm.revisions.at(-1)?.date || fm.date || new Date(),
        audience: fm.audience, profile: profile?.name, lang: fm.lang,
    }, told ? null : audienceMark);
}

export function describeDocument(fm: FrontmatterData, file: string | null, now: Date = new Date(), reviewMarks = 0): Record<string, unknown> {
    const last = fm.revisions.at(-1) ?? null;
    return {
        file,
        title:    fm.title,
        author:   fm.author,
        date:     fm.date,
        revision: fm.revision,
        status:   fm.status,
        released: isReleasedStatus(fm.status),
        mode:     fm.mode,
        theme:    fm.theme,
        style:    fm.style,
        audience: fm.audience,
        outputPattern: fm.outputPattern,
        revisionsVisible: fm.revisionsVisible,
        revisions: fm.revisions,
        approvals: fm.approvals,
        reviewDate:    fm.reviewDate,
        reviewOverdue: isReviewOverdue(fm.reviewDate, now),
        /** Sign-off rows still missing a name or a date. */
        approvalsOpen: fm.approvals.filter(a => !a.name.trim() || !a.date.trim()).length,
        /** Review marks (CriticMarkup) still in the text, included documents counted in. */
        reviewMarks,
        // Hoisted out of `revisions` because it is the one a release acts on, and
        // a caller should not have to know that "last" means "outgoing".
        lastRevision: last,
        lastRemarks:  last?.remarks ?? null,
        /** True when the release would append a row whose predecessor says nothing. */
        needsReleaseNote: isReleasedStatus(fm.status) && !(last?.remarks ?? '').trim(),
    };
}

/**
 * Maps a thrown value onto the text to print and the exit code to use.
 *
 * Shared by the process's top-level handler and by `--watch`, which reports a
 * failed run the same way but keeps going instead of exiting.
 */
export function describeError(err: unknown): { text: string; code: number } {
    if (err instanceof ExitError) return { text: err.message, code: err.exitCode };
    const msg: string = (err instanceof Error ? err.message : String(err));
    if (/timed out|ENOTFOUND|ECONNREFUSED|ECONNRESET/i.test(msg))
        return { text: `Network error: ${msg}`, code: 5 };
    return { text: (err instanceof Error ? err.stack : null) ?? msg, code: 1 };
}

// ── Watch mode ────────────────────────────────────────────────────────────────

/**
 * Runs the watch loop until a signal stops it.
 *
 * The loop itself — debounce, self-write suppression, queueing a change that
 * lands mid-export, and subscribing to the files the export read — lives in
 * `watch.ts` with its dependencies injected, so it is testable. What stays here
 * is the part that cannot be: the real export, the signal handlers, and blocking
 * the process.
 *
 * @param argv Passed through to each re-run, so `--watch` re-exports with the
 *             same flags it was started with.
 */
async function watchDocument(inputFile: string, argv?: string[]): Promise<void> {
    const handle = startWatch(inputFile, {
        run:     () => main({ inWatch: true, argv }),
        onError: (err: unknown) => console.error(describeError(err).text),
    });

    const stop = (): void => {
        handle.close();
        log('Stopped watching');
        process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    await new Promise<never>(() => { /* runs until a signal stops it */ });
}

/**
 * Only run when executed as the CLI, so the pipeline builders above can be
 * imported by a test without the process trying to export a document.
 */
if (require.main === module) main().catch(err => {
    const { text, code } = describeError(err);
    // Exit code 0 is a successful run whose whole output is text (--help,
    // --version, --list-*), so it belongs on stdout, not stderr.
    (code === 0 ? console.log : console.error)(text);
    exitAfterFlush(code);
});

/**
 * Exits once everything written to stdout and stderr has left the process.
 *
 * `process.exit` straight after a write drops whatever a pipe has not taken
 * yet: on macOS pipe writes are asynchronous, and under Node 20 a reader that
 * drains slowly (the VS Code extension, the MCP server) got the first 8 KB of
 * `--frontmatter-schema`, `--init` or `--list-* --json` and exit 0, so a cut
 * JSON document or half a template passed as a success. An empty write's
 * callback runs after every earlier write on that stream has been flushed.
 */
function exitAfterFlush(code: number): void {
    let pending = 2;
    const done = (): void => { if (--pending === 0) process.exit(code); };
    process.stdout.write('', done);
    process.stderr.write('', done);
}

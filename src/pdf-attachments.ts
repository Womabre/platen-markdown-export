import * as fs from 'fs';
import * as path from 'path';

// ── Attach Source: the document's Markdown inside its own PDF ─────────────────
//
// `Attach Source: true` embeds the source document in the PDF. WeasyPrint reads
// attachments itself, and how it is told where to find one matters: a file path
// is opened straight from the disk, past `--allowed-protocols`, and a `file://`
// URL is refused by it. So the bytes are held in memory, served by the run's own
// token-gated server (`ServeOptions.attachments` in weasyprint.ts), and named to
// WeasyPrint as an `http` URL. The protocol restriction stays as it is, and the
// path of a file never reaches the command line.

/** One file embedded in the PDF: what it is called there, and what it holds. */
export interface PdfAttachment {
    name: string;
    content: Buffer;
}

/**
 * The attachment for `Attach Source`: **the one place that decides which bytes
 * go into the PDF.**
 *
 * @param markdownFile The source document. Only its base name is shown in the PDF.
 * @param rendered     The document's text as this export has it, today's date
 *                     stamp included. The file itself is stamped only after the
 *                     output has landed, so reading the file here would attach a
 *                     version that is a moment later gone.
 *
 * When the file still says exactly that, its own bytes are used rather than the
 * text encoded again: a file that is not valid UTF-8 would otherwise come back
 * out of the PDF with its odd bytes replaced.
 */
export function sourceAttachment(markdownFile: string, rendered: string): PdfAttachment {
    let onDisk: Buffer | null = null;
    try { onDisk = fs.readFileSync(markdownFile); } catch { /* moved or removed since it was read: the text is enough */ }
    const unchanged = onDisk !== null && onDisk.toString('utf8') === rendered;
    return {
        name:    path.basename(markdownFile),
        content: unchanged ? onDisk! : Buffer.from(rendered, 'utf8'),
    };
}

/**
 * Why a PDF variant cannot carry a Markdown attachment, or null when it can.
 *
 * WeasyPrint does not refuse any of these. For PDF/A-1 it drops the attachment
 * without a word; for PDF/A-2 it keeps the entry and drops the contents, so a
 * reader lists a file nobody can open; for the rest it embeds the file and
 * labels the PDF as conforming to a standard it then breaks. Listed as what is
 * allowed, so a variant added later is refused until someone has checked it.
 */
export function attachmentRefusal(pdfVariant: string | null): string | null {
    if (pdfVariant === null || pdfVariant === 'debug') return null;
    if (/^pdf\/(?:a-3[abu]|a-4[ef]|ua-[12])$/.test(pdfVariant)) return null;
    if (pdfVariant.startsWith('pdf/a-1')) return `${pdfVariant} allows no attachments`;
    if (pdfVariant.startsWith('pdf/a-'))  return `${pdfVariant} allows only PDF/A files as attachments`;
    return `${pdfVariant} is a print-exchange format, which carries no attached files`;
}

/**
 * The WARNING for a document that asks for its source to be attached when this
 * export cannot do it, or null when it can. The PDF is then made without one.
 *
 * @param supports Whether the WeasyPrint in use has a flag (`weasyprintSupports`).
 */
export async function attachSourceProblem(
    pdfVariant: string | null,
    supports: (flag: string) => Promise<boolean>,
): Promise<string | null> {
    const refusal = attachmentRefusal(pdfVariant);
    if (refusal)
        return `WARNING: Attach Source: ${refusal}; the source is not attached `
             + '(an ordinary PDF, pdf/a-3b, pdf/a-4f and pdf/ua-1 take it)';
    if (!await supports('--attachment'))
        return 'WARNING: Attach Source: this WeasyPrint has no --attachment; the source is not attached. Update WeasyPrint.';
    return null;
}

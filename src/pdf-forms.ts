import { setAttr } from './attributes';
import { escHtml } from './frontmatter';
import { CHECKBOX_INPUT, isCheckedInput } from './html';
import { documentLabels } from './labels';

// ── PDF Forms: checkboxes and the sign-off table as fields to fill in ─────────
//
// `PDF Forms: true` swaps the print-safe SVG checkboxes for real ones and puts a
// text field in every empty cell of the sign-off table, and WeasyPrint is told
// to make a form of them (`--pdf-forms`). PDF only: the HTML export never comes
// here, and with the key off neither does the PDF.
//
// `--pdf-forms` is all or nothing: it makes a field of EVERY control in the
// page. `html: true` lets a document write its own, name them, and wrap them in
// a <form> whose submit button sends what the reader typed to an address the
// document chose. So only the fields made here may stay controls; everything
// else is turned into an element that cannot be one (`disarmControls`). CSS
// could not do that job: WeasyPrint decides by `appearance`, which a document's
// own <style> can set back.

/** The HTML a form control the document wrote itself becomes: same look, no field. */
const STATIC_ATTR = 'data-form-static';

/**
 * Renames every form control in `html` to an element WeasyPrint has no field for.
 *
 * Only the start of the tag is matched, never its end: where a hand-written tag
 * ends depends on its quoting, and a pattern that got that wrong would leave a
 * live control behind. `<input>` becomes `<wbr>` because that is a void element
 * too, so nothing after it ends up inside.
 */
function disarmControls(html: string): string {
    return html
        // `<isindex>` is not a control, but WeasyPrint's parser rewrites it as
        // `<form action><input …>` with the attributes it was given.
        .replace(/<(?:input|isindex)(?=[\s/>])/gi, `<wbr ${STATIC_ATTR}`)
        .replace(/<(?:button|select|textarea)(?=[\s/>])/gi, `<span ${STATIC_ATTR}`)
        .replace(/<\/(?:button|select|textarea)(?=[\s/>])/gi, '</span');
}

/**
 * Rendered HTML as one line of text for a `title`, still entity-escaped.
 *
 * `=` is written as a reference, so that nothing in an item's text
 * (`name=other`) reads as an attribute to the patterns in attributes.ts.
 */
function describe(html: string): string {
    const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/ (?=[.,;:!?)])/g, '').trim();
    const short = text.length > 200 ? `${text.slice(0, 200).replace(/(?:&[^;\s]*|[\uD800-\uDBFF])$/, '')}…` : text;
    return short.replace(/[<>]/g, '').replace(/"/g, '&quot;').replace(/=/g, '&#61;');
}

/** One field. `name` is always generated; `description` is what a screen reader says and a tooltip shows. */
function field(attributes: string, name: string, description: string): string {
    const tag = `<input ${attributes} name="${name}">`;
    return description ? setAttr(tag, 'title', description) : tag;
}

/** Where the text of a checkbox stops: the end of its item or cell, or the next thing in it. */
const ITEM_END = /<(?:\/?(?:li|ul|ol|dl|dd|td|th|tr|table|p|div|pre|h[1-6])|br|hr|input|svg)\b/gi;

/** Every checkbox as a field, and every other control in the document disarmed. */
function checkboxFields(html: string): string {
    let out = '';
    let at  = 0;
    let n   = 0;
    for (const m of html.matchAll(CHECKBOX_INPUT)) {
        const end = m.index + m[0].length;
        ITEM_END.lastIndex = end;
        const text = html.slice(end, ITEM_END.exec(html)?.index ?? html.length);
        out += disarmControls(html.slice(at, m.index));
        out += field(`class="form-check" type="checkbox"${isCheckedInput(m) ? ' checked' : ''}`, `task-${++n}`, describe(text));
        at = end;
    }
    return out + disarmControls(html.slice(at));
}

/** The sign-off tables `buildApprovalsBlock` (front-blocks.ts) emits, and one row of them. */
const APPROVALS_BLOCK = /<div class="doc-block doc-approvals">[\s\S]*?<\/table>/g;
const APPROVALS_ROW   = /<tr><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><td class="approval-signature"><\/td><\/tr>/g;

/** A text field in every empty cell of the sign-off table: name, date and signature. */
function approvalFields(html: string, lang: string): string {
    const l = documentLabels(lang);
    let n = 0;
    return html.replace(APPROVALS_BLOCK, block => block.replace(APPROVALS_ROW,
        (_row, role: string, name: string, date: string) => {
            n++;
            const text = (key: string, label: string): string => field('class="form-text" type="text"',
                `approval-${n}-${key}`, describe(role.trim() ? `${role}: ${escHtml(label)}` : escHtml(label)));
            const cell = (value: string, key: string, label: string): string =>
                value.trim() ? `<td>${value}</td>` : `<td class="form-cell">${text(key, label)}</td>`;
            return `<tr><td>${role}</td>${cell(name, 'name', l.approvalName)}${cell(date, 'date', l.approvalDate)}`
                 + `<td class="approval-signature form-cell">${text('signature', l.approvalSignature)}</td></tr>`;
        }));
}

/**
 * Turns the checkboxes and the open cells of the sign-off table into fields, in
 * place of `replaceTaskListInputs` (html.ts). After it, every `<input>` in the
 * document is one of ours.
 */
export function applyPdfForms(html: string, lang: string): string {
    return approvalFields(checkboxFields(html), lang);
}

/** Whether a document that went through {@link applyPdfForms} has anything to fill in. */
export function hasFormFields(html: string): boolean {
    return /<input\s/i.test(html);
}

/**
 * Why a PDF variant cannot carry a form, or null when it can.
 *
 * WeasyPrint makes the form whatever the variant says. PDF/A wants every field
 * drawn in the file itself and forbids asking the reader to draw it
 * (`NeedAppearances`), which is exactly what WeasyPrint does; PDF/X is for a
 * press. PDF/UA wants tagged fields with a description, which these have.
 */
export function pdfFormsRefusal(pdfVariant: string | null): string | null {
    if (pdfVariant === null || pdfVariant === 'debug' || pdfVariant.startsWith('pdf/ua-')) return null;
    if (pdfVariant.startsWith('pdf/a-')) return `the form fields WeasyPrint makes are not valid in ${pdfVariant}`;
    return `${pdfVariant} is a print-exchange format, which has no form fields`;
}

/**
 * The WARNING for a document that asks for a form when this export cannot make
 * one, or null when it can. The PDF then has the static checkboxes and table.
 *
 * @param supports Whether the WeasyPrint in use has a flag (`weasyprintSupports`).
 */
export async function pdfFormsProblem(
    pdfVariant: string | null,
    supports: (flag: string) => Promise<boolean>,
): Promise<string | null> {
    const refusal = pdfFormsRefusal(pdfVariant);
    if (refusal)
        return `WARNING: PDF Forms: ${refusal}; nothing in the PDF can be filled in (an ordinary PDF and pdf/ua-1 can)`;
    if (!await supports('--pdf-forms'))
        return 'WARNING: PDF Forms: this WeasyPrint has no --pdf-forms; nothing in the PDF can be filled in. Update WeasyPrint.';
    return null;
}

/**
 * The fields themselves. A checkbox is the size of the SVG it stands in for;
 * its border is drawn on the page and the tick by the PDF reader, in `color`.
 * A text field has no border of its own: the table cell already is one, and
 * readers tint a field that can be typed in.
 */
export const PDF_FORMS_CSS = `
input.form-check {
    display: inline-block; box-sizing: border-box; width: 15px; height: 15px; padding: 1px;
    margin: 0 5px 0 0; vertical-align: -3px;
    border: 1.5px solid #bbb; border-radius: 2.5px; background: none; color: #2563eb;
}
input.form-check::before { display: none; }
.doc-block-table td.form-cell { padding: 2px 4px; min-width: 7em; vertical-align: middle; }
input.form-text {
    display: block; box-sizing: border-box; width: 100%; height: 2em; margin: 0; padding: 0;
    border: none; background: none; color: inherit; font: inherit;
}
td.approval-signature input.form-text { height: 2.6em; }
[${STATIC_ATTR}] {
    display: inline-block; min-width: 1em; min-height: 1.2em; padding: 0.1em 0.4em;
    border: 1px solid #bbb; border-radius: 2.5px;
}
wbr[${STATIC_ATTR}][value]::before { content: attr(value); }
wbr[${STATIC_ATTR}][type="hidden" i] { display: none; }
`;

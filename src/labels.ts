// ── Document-language labels ─────────────────────────────────────────────────
//
// Every piece of text the exporter itself writes into a document, per `Lang`.
// One table, so a new language or a new label is added in one place rather than
// in a table per module that each fall out of step with the others.

export interface DocumentLabels {
    /** Glossary section heading and its two column headers. */
    glossaryHeading: string;
    glossaryAbbr:    string;
    glossaryDef:     string;
    /** Caption prefixes, rendered as "<table> 1." / "<figure> 1.". */
    table:  string;
    figure: string;
    /** Headings of the optional caption indexes. */
    listOfTables:  string;
    listOfFigures: string;
    /** Label of a heading marked `{.appendix}`: "<appendix> A.". */
    appendix: string;
    /** Word before the page number of a `{.page-ref}` link: "(<pageRef> 12)". */
    pageRef: string;
    /** Heading and column headers of the `Approvals` sign-off table. */
    approvalsHeading:  string;
    approvalRole:      string;
    approvalName:      string;
    approvalDate:      string;
    approvalSignature: string;
    /** Heading and column headers of the `Document Register`. */
    registerHeading:  string;
    registerDocument: string;
    registerRevision: string;
    registerStatus:   string;
    registerDate:     string;
    /** The legend of a `--diff` redline. */
    redlineHeading:      string;
    redlineAdded:        string;
    redlineRemoved:      string;
    redlineChanged:      string;
    redlineComparedWith: string;
    /** The `Uncontrolled Copy` margin line: "<uncontrolledCopy> - <exportedOn> <date>". */
    uncontrolledCopy: string;
    exportedOn:       string;
    /** What a review comment (`{>> … <<}`) is introduced with: "<reviewComment>: …". */
    reviewComment: string;
}

const LABELS: Record<string, DocumentLabels> = {
    en: {
        glossaryHeading: 'Abbreviations', glossaryAbbr: 'Abbreviation', glossaryDef: 'Description',
        table: 'Table', figure: 'Figure',
        listOfTables: 'List of Tables', listOfFigures: 'List of Figures',
        appendix: 'Appendix',
        pageRef: 'page',
        approvalsHeading: 'Approval', approvalRole: 'Role', approvalName: 'Name', approvalDate: 'Date', approvalSignature: 'Signature',
        registerHeading: 'Document register', registerDocument: 'Document', registerRevision: 'Revision', registerStatus: 'Status', registerDate: 'Date',
        redlineHeading: 'Changes', redlineAdded: 'Added', redlineRemoved: 'Removed', redlineChanged: 'Changed', redlineComparedWith: 'Compared with',
        uncontrolledCopy: 'Uncontrolled copy', exportedOn: 'exported',
        reviewComment: 'Comment',
    },
    nl: {
        glossaryHeading: 'Afkortingen', glossaryAbbr: 'Afkorting', glossaryDef: 'Omschrijving',
        table: 'Tabel', figure: 'Figuur',
        listOfTables: 'Lijst van tabellen', listOfFigures: 'Lijst van figuren',
        appendix: 'Bijlage',
        pageRef: 'blz.',
        approvalsHeading: 'Goedkeuring', approvalRole: 'Rol', approvalName: 'Naam', approvalDate: 'Datum', approvalSignature: 'Handtekening',
        registerHeading: 'Documentenoverzicht', registerDocument: 'Document', registerRevision: 'Revisie', registerStatus: 'Status', registerDate: 'Datum',
        redlineHeading: 'Wijzigingen', redlineAdded: 'Toegevoegd', redlineRemoved: 'Verwijderd', redlineChanged: 'Gewijzigd', redlineComparedWith: 'Vergeleken met',
        uncontrolledCopy: 'Niet-beheerste kopie', exportedOn: 'geëxporteerd op',
        reviewComment: 'Opmerking',
    },
    de: {
        glossaryHeading: 'Abkürzungen', glossaryAbbr: 'Abkürzung', glossaryDef: 'Beschreibung',
        table: 'Tabelle', figure: 'Abbildung',
        listOfTables: 'Tabellenverzeichnis', listOfFigures: 'Abbildungsverzeichnis',
        appendix: 'Anhang',
        pageRef: 'S.',
        approvalsHeading: 'Freigabe', approvalRole: 'Rolle', approvalName: 'Name', approvalDate: 'Datum', approvalSignature: 'Unterschrift',
        registerHeading: 'Dokumentenverzeichnis', registerDocument: 'Dokument', registerRevision: 'Revision', registerStatus: 'Status', registerDate: 'Datum',
        redlineHeading: 'Änderungen', redlineAdded: 'Hinzugefügt', redlineRemoved: 'Entfernt', redlineChanged: 'Geändert', redlineComparedWith: 'Verglichen mit',
        uncontrolledCopy: 'Nicht gelenkte Kopie', exportedOn: 'exportiert am',
        reviewComment: 'Kommentar',
    },
    fr: {
        glossaryHeading: 'Abréviations', glossaryAbbr: 'Abréviation', glossaryDef: 'Description',
        table: 'Tableau', figure: 'Figure',
        listOfTables: 'Liste des tableaux', listOfFigures: 'Liste des figures',
        appendix: 'Annexe',
        pageRef: 'p.',
        approvalsHeading: 'Approbation', approvalRole: 'Rôle', approvalName: 'Nom', approvalDate: 'Date', approvalSignature: 'Signature',
        registerHeading: 'Registre des documents', registerDocument: 'Document', registerRevision: 'Révision', registerStatus: 'Statut', registerDate: 'Date',
        redlineHeading: 'Modifications', redlineAdded: 'Ajouté', redlineRemoved: 'Supprimé', redlineChanged: 'Modifié', redlineComparedWith: 'Comparé à',
        uncontrolledCopy: 'Copie non maîtrisée', exportedOn: 'exportée le',
        reviewComment: 'Commentaire',
    },
    es: {
        glossaryHeading: 'Abreviaturas', glossaryAbbr: 'Abreviatura', glossaryDef: 'Descripción',
        table: 'Tabla', figure: 'Figura',
        listOfTables: 'Índice de tablas', listOfFigures: 'Índice de figuras',
        appendix: 'Anexo',
        pageRef: 'pág.',
        approvalsHeading: 'Aprobación', approvalRole: 'Función', approvalName: 'Nombre', approvalDate: 'Fecha', approvalSignature: 'Firma',
        registerHeading: 'Registro de documentos', registerDocument: 'Documento', registerRevision: 'Revisión', registerStatus: 'Estado', registerDate: 'Fecha',
        redlineHeading: 'Cambios', redlineAdded: 'Añadido', redlineRemoved: 'Eliminado', redlineChanged: 'Modificado', redlineComparedWith: 'Comparado con',
        uncontrolledCopy: 'Copia no controlada', exportedOn: 'exportada el',
        reviewComment: 'Comentario',
    },
};

/**
 * The labels for a `Lang` value, falling back to English. Only the primary
 * language subtag counts, so `nl-NL` and `nl_BE` get the Dutch labels rather
 * than silently falling through to English.
 */
export function documentLabels(lang: string | null | undefined): DocumentLabels {
    const primary = (lang ?? '').trim().toLowerCase().split(/[-_]/)[0];
    return LABELS[primary] ?? LABELS.en;
}

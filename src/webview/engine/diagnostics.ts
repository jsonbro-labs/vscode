/**
 * What the engine had to do to make sense of the input.
 *
 * Each record names one repair and where it happened, so the panel can show the
 * reader what changed rather than asking them to take it on faith.
 */

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export type DiagnosticKind =
    // Cosmetic: the document meant one thing and spelled it another way.
    | 'single-quotes'
    | 'unquoted-key'
    | 'python-literal'
    | 'trailing-comma'
    | 'comment'
    | 'number-format'
    | 'duplicate-key'
    | 'escaped-quotes'
    // Structural: something was missing or in the wrong place.
    | 'missing-comma'
    | 'missing-colon'
    | 'missing-value'
    | 'unterminated-string'
    | 'unclosed-container'
    | 'mismatched-bracket'
    | 'unexpected-token'
    | 'trailing-content'
    | 'empty-document';

export interface Diagnostic {
    kind: DiagnosticKind;
    severity: DiagnosticSeverity;
    /** Phrased for a reader: what was wrong and what was done about it. */
    message: string;
    /** Character offset into the source text. */
    offset: number;
    length: number;
    /** 1-based, for display. */
    line: number;
    column: number;
}

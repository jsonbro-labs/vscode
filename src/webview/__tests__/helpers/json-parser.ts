/** The questions the parser suite asks, put to the engine. */
import type { Diagnostic, DiagnosticKind } from '../../engine/diagnostics';
import { parseJson } from '../../engine/engine';
import { formatText } from '../../engine/pretty-document';

/** Repairs that changed the shape of the document rather than its spelling. */
const STRUCTURAL: readonly DiagnosticKind[] = [
    'missing-comma',
    'missing-colon',
    'missing-value',
    'unterminated-string',
    'unclosed-container',
    'mismatched-bracket',
    'unexpected-token',
    'trailing-content',
    'empty-document'
];

export const JSONParser = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    parseFlexible: (input: string): any => parseJson(input),

    parseWithStatus(input: string) {
        const { doc, diagnostics } = formatText(input);
        doc.release();
        const problem = diagnostics.find((it: Diagnostic) => it.severity !== 'info');
        return {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            parsed: parseJson(input) as any,
            wasStructurallyFixed: diagnostics.some(it => STRUCTURAL.includes(it.kind)),
            diagnostics,
            originalError: problem?.message
        };
    }
};

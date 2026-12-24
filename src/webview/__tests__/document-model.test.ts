import { FoldState } from '../engine/folds';
import { formatText, LineKind } from '../engine/pretty-document';

function format(json: string, indent?: number) {
    const { doc } = formatText(json, indent);
    return { text: doc.toString(), doc };
}

describe('formatText', () => {
    it('puts every value on a line of its own', () => {
        expect(format('{"a":1,"b":[1,2],"c":{"d":true}}').text).toBe(
            ['{', '  "a": 1,', '  "b": [', '    1,', '    2', '  ],', '  "c": {', '    "d": true', '  }', '}'].join(
                '\n'
            )
        );
    });

    it('matches what JSON.stringify would produce', () => {
        const cases = [
            '{"a":1}',
            '[1,[2,[3,[4]]]]',
            '{"a":{"b":{"c":[]}}}',
            '{"empty":{},"list":[],"n":null,"f":false}',
            '[{"x":1},{"y":2}]',
            '"just a string"',
            '42',
            'null',
            '{"escaped":"line\\nbreak \\"quoted\\" \\\\ tab\\t"}',
            '{"unicode":"\\u00e9\\u4e2d"}'
        ];

        for (const source of cases) {
            expect(format(source).text).toBe(JSON.stringify(JSON.parse(source), null, 2));
        }
    });

    it('honours the indent width', () => {
        expect(format('{"a":{"b":1}}', 4).text).toBe(
            ['{', '    "a": {', '        "b": 1', '    }', '}'].join('\n')
        );
    });

    it('formats repaired input', () => {
        expect(format("{a: 'x', b: True,}").text).toBe(
            ['{', '  "a": "x",', '  "b": true', '}'].join('\n')
        );
    });

    it('keeps empty containers on one line', () => {
        const { text, doc } = format('{"a":{},"b":[]}');

        expect(text).toBe(['{', '  "a": {},', '  "b": []', '}'].join('\n'));
        expect(doc.isFoldable(1)).toBe(false);
    });

    describe('line table', () => {
        it('records where each line starts', () => {
            const { text, doc } = format('{"a":1,"b":2}');

            expect(doc.lineCount).toBe(4);
            for (let i = 0; i < doc.lineCount; i++) {
                const { start, end } = doc.line(i);
                expect(text.slice(start, end)).toBe(text.split('\n')[i]);
                expect(doc.lineText(i)).toBe(text.split('\n')[i]);
            }
        });

        it('records nesting depth', () => {
            const { doc } = format('{"a":{"b":1}}');

            expect(doc.line(0).depth).toBe(0); // {
            expect(doc.line(1).depth).toBe(1); //   "a": {
            expect(doc.line(2).depth).toBe(2); //     "b": 1
            expect(doc.line(3).depth).toBe(1); //   }
        });

        it('pairs each container with the line that closes it', () => {
            const { doc } = format('{"a":[1,2],"b":3}');
            // 0 {  1 "a": [  2 1  3 2  4 ]  5 "b": 3  6 }
            expect(doc.line(0).foldEnd).toBe(6);
            expect(doc.line(1).foldEnd).toBe(4);
            expect(doc.isFoldable(2)).toBe(false);
        });
    });

    describe('scale', () => {
        it('formats a large document in reasonable time and without deep recursion', () => {
            const rows = Array.from({ length: 20_000 }, (_, i) => ({
                id: i,
                name: `row ${i}`,
                tags: ['a', 'b'],
                nested: { value: i * 2 }
            }));
            const source = JSON.stringify({ rows });

            const started = Date.now();
            const { doc } = formatText(source);
            const elapsed = Date.now() - started;

            expect(doc.lineCount).toBeGreaterThan(200_000);
            expect(elapsed).toBeLessThan(10_000);
        });

        it('formats a deeply nested document without overflowing the stack', () => {
            const depth = 5_000;
            const source = '['.repeat(depth) + ']'.repeat(depth);

            const { doc } = formatText(source);

            // The innermost pair is empty, so it stays on one line: the
            // opening brackets take `depth` lines and the closers `depth - 1`.
            expect(doc.lineCount).toBe(depth * 2 - 1);
            expect(doc.line(0).foldEnd).toBe(depth * 2 - 2);
        });

        /* The indentation alone of this one is 800 million characters. */
        it('says so when a document would be too long to copy', () => {
            const depth = 20_000;
            const source = '['.repeat(depth) + ']'.repeat(depth);

            expect(() => formatText(source)).toThrow('too large to show');
            // Still in working order, and so is the panel's shared engine.
            expect(formatText('[1]').doc.lineCount).toBe(3);
        });
    });
});

describe('FoldState', () => {
    /** `{ a: [1,2], b: 3 }` formatted: 7 lines, folds at 0 and 1. */
    function sample() {
        const { doc } = format('{"a":[1,2],"b":3}');
        return { doc, folds: new FoldState(doc) };
    }

    it('shows every line when nothing is folded', () => {
        const { doc, folds } = sample();

        expect(folds.visibleCount).toBe(doc.lineCount);
        for (let i = 0; i < doc.lineCount; i++) {
            expect(folds.lineAt(i)).toBe(i);
            expect(folds.rowAt(i)).toBe(i);
        }
    });

    it('hides the body of a collapsed fold', () => {
        const { folds } = sample();
        folds.toggle(1); // "a": [ ... ] hides lines 2..4

        expect(folds.isCollapsed(1)).toBe(true);
        expect(folds.visibleCount).toBe(4); // 0, 1, 5, 6

        expect(folds.lineAt(0)).toBe(0);
        expect(folds.lineAt(1)).toBe(1);
        expect(folds.lineAt(2)).toBe(5);
        expect(folds.lineAt(3)).toBe(6);

        expect(folds.rowAt(3)).toBe(-1);
        expect(folds.rowAt(5)).toBe(2);
    });

    it('reopens a fold', () => {
        const { doc, folds } = sample();
        folds.toggle(1);
        folds.toggle(1);

        expect(folds.visibleCount).toBe(doc.lineCount);
    });

    it('ignores lines that open nothing', () => {
        const { doc, folds } = sample();
        folds.toggle(2);

        expect(folds.visibleCount).toBe(doc.lineCount);
    });

    /*
     * A fold inside a collapsed fold hides nothing extra. Merging the ranges
     * keeps the visible-row arithmetic a single pass over a short list.
     */
    it('merges a nested fold into the one that already hides it', () => {
        const { folds } = sample();
        folds.toggle(0); // hides 1..6
        folds.toggle(1); // already hidden

        expect(folds.visibleCount).toBe(1);
        expect(folds.lineAt(0)).toBe(0);
    });

    it('collapses and expands everything', () => {
        const { doc, folds } = sample();

        folds.collapseAll();
        expect(folds.visibleCount).toBe(1);

        folds.expandAll();
        expect(folds.visibleCount).toBe(doc.lineCount);
    });

    it('keeps row and line lookups consistent across many folds', () => {
        const { doc } = formatText(JSON.stringify({ a: [1, 2, 3], b: [4, 5, 6], c: [7, 8, 9] }));
        const folds = new FoldState(doc);

        for (let line = 0; line < doc.lineCount; line++) {
            if (doc.isFoldable(line) && line > 0) {
                folds.toggle(line);
            }
        }

        for (let row = 0; row < folds.visibleCount; row++) {
            expect(folds.rowAt(folds.lineAt(row))).toBe(row);
        }
    });
});

/*
 * These are the operations the visual view leans on, and on a document with a
 * million nodes each of them used to walk, allocate or sort something the size
 * of the document. What matters is that the cheaper implementation still says
 * exactly what the old one did.
 */
describe('FoldState at scale', () => {
    /** A wide document: one array of `count` small objects. */
    function wide(count: number) {
        const json = JSON.stringify({
            rows: Array.from({ length: count }, (_, i) => ({ id: i, tags: ['a', 'b'] }))
        });
        const doc = formatText(json).doc;
        return { doc, folds: new FoldState(doc, { hideClosers: true }) };
    }

    it('hides every closing bracket without listing them', () => {
        const { doc, folds } = wide(200);
        for (let line = 0; line < doc.lineCount; line++) {
            if (doc.line(line).kind === LineKind.Closer) {
                expect(folds.rowAt(line)).toBe(-1);
            }
        }
    });

    it('collapses below a depth in one step', () => {
        const { doc, folds } = wide(50);
        folds.collapseBelowDepth(2);

        for (let row = 0; row < folds.visibleCount; row++) {
            expect(doc.line(folds.lineAt(row)).depth).toBeLessThanOrEqual(2);
        }
    });

    it('agrees with collapsing each container by hand', () => {
        const byDepth = wide(30);
        byDepth.folds.collapseBelowDepth(1);

        const byHand = wide(30);
        byHand.folds.expandAll();
        for (let line = 0; line < byHand.doc.lineCount; line++) {
            if (byHand.doc.isFoldable(line) && byHand.doc.line(line).depth >= 1) {
                byHand.folds.toggle(line);
            }
        }

        expect(byDepth.folds.visibleCount).toBe(byHand.folds.visibleCount);
    });

    it('opens everything hiding a line in one pass', () => {
        const { doc, folds } = wide(40);
        folds.collapseAll();

        const deep = doc.lineForPath(['rows', '20', 'tags', '1']);
        expect(folds.rowAt(deep)).toBe(-1);

        expect(folds.expose(deep)).toBe(true);
        expect(folds.rowAt(deep)).toBeGreaterThanOrEqual(0);
    });

    it('says nothing changed when the line is already visible', () => {
        const { doc, folds } = wide(10);
        expect(folds.expose(doc.lineForPath(['rows', '0', 'id']))).toBe(false);
    });

    it('leaves one row of a collapsed document', () => {
        const { folds } = wide(2000);
        folds.collapseAll();

        // Everything below the root is one contiguous block.
        expect(folds.visibleCount).toBe(1);
    });

    it('keeps row and line consistent however wide the document', () => {
        const { folds } = wide(500);
        folds.collapseBelowDepth(2);

        for (let row = 0; row < folds.visibleCount; row += 7) {
            expect(folds.rowAt(folds.lineAt(row))).toBe(row);
        }
    });

    it('stays quick on a document with a million nodes', () => {
        const { folds } = wide(60_000);

        const started = Date.now();
        folds.collapseAll();
        folds.collapseBelowDepth(2);
        folds.expandAll();

        expect(Date.now() - started).toBeLessThan(3000);
    });
});

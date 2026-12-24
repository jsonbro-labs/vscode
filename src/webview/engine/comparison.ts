/**
 * Two documents being compared, kept in the engine.
 *
 * The engine holds on to the original and to what differs, so applying a
 * selection of changes only takes their positions in the list.
 */
import type { Diagnostic } from './diagnostics';
import { engineFor, type Engine } from './engine';
import { finishFormat, type PrettyDocument } from './pretty-document';

export type DiffType = 'added' | 'removed' | 'modified';

/**
 * Whether a path segment indexes an array or names an object property.
 *
 * A path is just strings, so `"0"` is ambiguous: it is an array index in
 * `[{...}]` and a property name in `{"0": ...}`.
 */
export type PathSegmentKind = 'key' | 'index';

export interface DiffResult {
    type: DiffType;
    path: string[];
    /** Parallel to `path`. */
    kinds: PathSegmentKind[];
    /** Absent for something added, or if there is `oldText` instead. */
    oldValue?: unknown;
    /** Absent for something removed, or if there is `newText` instead. */
    newValue?: unknown;
    /**
     * In place of a value with a number that JavaScript would round, as it does
     * a long identifier: its JSON, on several lines if it is longer than 80.
     */
    oldText?: string;
    newText?: string;
    /**
     * For an element added to an array: the position in the *old* array it
     * belongs before. `path` carries the position in the new array, which is
     * what the reader wants to see but not what insertion needs.
     */
    arrayAnchor?: number;
}

export interface CompareOptions {
    /** Leaves out what only the modified document has. */
    strict?: boolean;
    /** Ceiling on the quadratic array alignment pass. */
    alignBudget?: number;
    /** Spaces per level for the two formatted documents. */
    indent?: number;
}

const DEFAULT_ALIGN_BUDGET = 1_000_000;

export interface ComparedSide {
    /** The repaired document, formatted. Belongs to the caller. */
    doc: PrettyDocument;
    diagnostics: Diagnostic[];
}

export class Comparison {
    public readonly left: ComparedSide;
    public readonly right: ComparedSide;
    /** In document order. */
    public readonly changes: DiffResult[];

    private readonly engine: Engine;
    private readonly id: number;
    private released = false;

    /** Reads both documents, repairing them as needed, and compares them. */
    constructor(left: string, right: string, options: CompareOptions = {}) {
        this.engine = engineFor(left.length + right.length);
        this.id = this.engine.call('new_comparison');
        const indent = options.indent ?? 2;
        const taken: ComparedSide[] = [];
        try {
            taken.push(this.take(0, left, indent));
            taken.push(this.take(1, right, indent));
            this.engine.attempt(
                'compare_sides',
                this.id,
                options.strict ? 1 : 0,
                Math.max(0, Math.min(options.alignBudget ?? DEFAULT_ALIGN_BUDGET, 0xffffffff))
            );
            this.changes = JSON.parse(this.engine.report()) as DiffResult[];
            this.engine.call('clear_results');
        } catch (error) {
            // Nobody will ever hold this, so nobody else can give it back.
            taken.forEach(side => side.doc.release());
            this.release();
            throw error;
        }
        [this.left, this.right] = taken;
    }

    private take(side: number, text: string, indent: number): ComparedSide {
        this.engine.pushText(text);
        return finishFormat(this.engine, this.engine.attempt('take_side', this.id, side, indent));
    }

    /** Gives the memory back. The two documents are released on their own. */
    public release(): void {
        // Once only: the number may belong to another comparison by then.
        if (!this.released && !this.engine.broken) {
            this.engine.call('drop_comparison', this.id);
        }
        this.released = true;
    }

    /**
     * The original with the changes at these positions of `changes` applied,
     * as formatted text.
     *
     * Always worked out from the original as it was compared, so the result
     * does not depend on what was applied before or in which order.
     */
    public apply(chosen: readonly number[], indent = 2): string {
        this.engine.writeNumbers([...chosen].sort((a, b) => a - b));
        this.engine.attempt('apply_changes', this.id, indent);
        const text = this.engine.text();
        this.engine.call('clear_results');
        return text;
    }
}

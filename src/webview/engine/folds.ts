/**
 * Which containers are folded shut, and which row shows which line.
 *
 * Folding is a property of the view rather than of the text, so two views of
 * one document can fold differently. The engine keeps the state; collapsing a
 * node the size of the document costs it one pass over the lines.
 */
import type { PrettyDocument } from './pretty-document';
import type { Engine } from './engine';

export interface FoldStateOptions {
    /**
     * Leaves out lines that only close a container.
     *
     * The tree uses this: `}` on its own is a line of the formatted document
     * but not a node of the tree.
     */
    hideClosers?: boolean;
}

export interface GraphShape {
    nodes: { line: number; depth: number; collapsed: boolean; expandable: boolean }[];
    edges: { from: number; to: number }[];
    /** Set when the budget left some of the document out. */
    truncated: boolean;
}

export class FoldState {
    private readonly engine: Engine;
    private readonly id: number;
    /** Kept rather than asked for: the virtual list reads it on every frame. */
    private visible = 0;
    private released = false;

    constructor(doc: PrettyDocument, options: FoldStateOptions = {}) {
        this.engine = doc.engine;
        this.id = this.engine.attempt('new_folds', doc.id, options.hideClosers ? 1 : 0);
        this.recount();
    }

    /** Gives the memory back. */
    public release(): void {
        // Once only: the number may belong to other folds by then.
        if (!this.released && !this.engine.broken) {
            this.engine.call('drop_folds', this.id);
        }
        this.released = true;
    }

    public get visibleCount(): number {
        return this.visible;
    }

    public isCollapsed(line: number): boolean {
        return this.engine.call('is_collapsed', this.id, line) === 1;
    }

    public toggle(line: number): void {
        this.engine.attempt('toggle', this.id, line);
        this.recount();
    }

    public collapseAll(): void {
        this.collapseBelowDepth(0);
    }

    /** Collapses every container at or below `depth`, opening the rest. */
    public collapseBelowDepth(depth: number): void {
        this.engine.attempt('collapse_below_depth', this.id, depth);
        this.recount();
    }

    public expandAll(): void {
        this.engine.attempt('expand_all', this.id);
        this.recount();
    }

    /** Opens every fold hiding `line`. Reports whether any did. */
    public expose(line: number): boolean {
        const opened = this.engine.attempt('expose', this.id, line) === 2;
        this.recount();
        return opened;
    }

    /** The document line shown at visible row `row`, or -1 past the end. */
    public lineAt(row: number): number {
        return this.engine.call('line_at', this.id, row) - 1;
    }

    /** The visible row showing `line`, or -1 when it is hidden. */
    public rowAt(line: number): number {
        return this.engine.call('row_at', this.id, line) - 1;
    }

    /** The nodes on view and the links between them, up to `budget` nodes. */
    public graph(budget: number): GraphShape {
        this.engine.attempt('graph', this.id, budget);
        const numbers = this.engine.numbers();
        const [truncated, count] = numbers;
        const nodes: GraphShape['nodes'] = [];
        let at = 2;
        for (; nodes.length < count; at += 4) {
            nodes.push({
                line: numbers[at],
                depth: numbers[at + 1],
                collapsed: numbers[at + 2] === 1,
                expandable: numbers[at + 3] === 1
            });
        }
        const edges: GraphShape['edges'] = [];
        for (; at < numbers.length; at += 2) {
            edges.push({ from: numbers[at], to: numbers[at + 1] });
        }
        return { nodes, edges, truncated: truncated === 1 };
    }

    private recount(): void {
        this.visible = this.engine.call('visible_count', this.id);
    }
}

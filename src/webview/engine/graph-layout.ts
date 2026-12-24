/**
 * Placing the document's nodes as a graph.
 *
 * The same nodes the tree shows, arranged as boxes and links instead of rows. Depth becomes a column and siblings stack down a column, with a parent
 * centred on the children it actually has -- which is what makes the shape
 * readable rather than a comb.
 *
 * Pure arithmetic over what the engine reports: no DOM, no measurement.
 */
import type { FoldState } from './folds';

/** Horizontal distance between one depth and the next. */
export const COLUMN_WIDTH = 220;

/** Vertical distance between two nodes in the same column. */
export const ROW_HEIGHT = 44;

export const NODE_WIDTH = 210;
export const NODE_HEIGHT = 32;

/**
 * How many nodes are drawn before the layout stops.
 *
 * A graph is a picture, and a picture of a hundred thousand boxes is not one.
 * Past this the layout stops descending and says so, rather than producing
 * something no browser can draw and no reader can use.
 */
export const DEFAULT_NODE_BUDGET = 2000;

export interface GraphNode {
    line: number;
    depth: number;
    x: number;
    y: number;
    /** True when this node has children that are currently hidden. */
    collapsed: boolean;
    /** True when it has children at all. */
    expandable: boolean;
}

export interface GraphEdge {
    from: number;
    to: number;
}

export interface GraphLayout {
    nodes: GraphNode[];
    edges: GraphEdge[];
    width: number;
    height: number;
    /** Set when the budget stopped the layout short of the whole document. */
    truncated: boolean;
}

export interface LayoutOptions {
    budget?: number;
}

/**
 * Lays out every node currently visible in `folds`.
 *
 * Which nodes those are, and how they connect, comes from the engine in
 * document order. A node without drawn children takes the next free row; any
 * other sits halfway between its first and last child, so going backwards finds
 * every child placed before its parent.
 */
export function layoutGraph(folds: FoldState, options: LayoutOptions = {}): GraphLayout {
    const { nodes, edges, truncated } = folds.graph(options.budget ?? DEFAULT_NODE_BUDGET);
    if (nodes.length === 0) {
        return { nodes: [], edges, width: 0, height: 0, truncated };
    }

    /** The first and last child drawn for each container. */
    const span = new Map<number, { first: number; last: number }>();
    for (const { from, to } of edges) {
        const known = span.get(from);
        if (known) {
            known.last = to;
        } else {
            span.set(from, { first: to, last: to });
        }
    }

    const slotOf = new Map<number, number>();
    let rows = 0;
    for (const { line } of nodes) {
        if (!span.has(line)) {
            slotOf.set(line, rows++);
        }
    }
    let deepest = 0;
    for (let i = nodes.length - 1; i >= 0; i--) {
        const { line, depth } = nodes[i];
        const children = span.get(line);
        if (children) {
            const [first, last] = [slotOf.get(children.first), slotOf.get(children.last)];
            slotOf.set(line, ((first ?? 0) + (last ?? 0)) / 2);
        }
        deepest = Math.max(deepest, depth);
    }

    return {
        nodes: nodes.map(node => ({
            ...node,
            x: node.depth * COLUMN_WIDTH,
            y: (slotOf.get(node.line) ?? 0) * ROW_HEIGHT
        })),
        edges,
        width: deepest * COLUMN_WIDTH + NODE_WIDTH,
        height: rows * ROW_HEIGHT,
        truncated
    };
}

/** The curve joining a parent's right edge to a child's left edge. */
export function edgePath(from: GraphNode, to: GraphNode): string {
    const x1 = from.x + NODE_WIDTH;
    const y1 = from.y + NODE_HEIGHT / 2;
    const x2 = to.x;
    const y2 = to.y + NODE_HEIGHT / 2;
    const bend = Math.max(20, (x2 - x1) / 2);

    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}

/**
 * A formatted document, kept in the engine.
 *
 * The text and what is on each of its lines stay in the engine's memory; this
 * asks for them a line at a time, which is all a view that only draws what is
 * on screen ever needs. The text view, the tree and the graph all read the same
 * one.
 *
 * Whoever creates a document owns it and releases it once nothing shows it any
 * more, since the engine cannot tell when JavaScript has lost interest.
 */
import type { Diagnostic } from './diagnostics';
import {
    Engine,
    EngineRefusal,
    engineFor,
    type Handover
} from './engine';

/** What sits on a line. A closer is the `}` or `]` ending a longer container. */
export const LineKind = { Scalar: 0, Object: 1, Array: 2, Closer: 3 } as const;
export type LineKind = (typeof LineKind)[keyof typeof LineKind];

/** Everything recorded about a line. Positions are characters of the whole text. */
export interface LineInfo {
    start: number;
    /** Without the line break. */
    end: number;
    depth: number;
    kind: LineKind;
    /** The line of the closing bracket, or 0 when nothing folds here. */
    foldEnd: number;
    childCount: number;
    /** Position among the container's items, counting from zero. */
    ordinal: number;
    /** The container's line; for a closer, the container it closes. */
    parent: number;
}

/** A coloured part of a line. */
export interface Span {
    start: number;
    end: number;
    className: string;
}

/** In the order the engine numbers them. */
const TOKEN_CLASSES = [
    'key',
    'string',
    'number',
    'boolean',
    'null',
    'brace',
    'bracket',
    'comma',
    'colon'
] as const;

export type NodeType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

/** One line as a node of the tree. */
export interface NodeView {
    line: number;
    depth: number;
    type: NodeType;
    /** The property name, decoded. Empty for array elements and the root. */
    key: string;
    /** True when the node is an element of an array rather than a property. */
    indexed: boolean;
    /** An array element's position, counting from zero; -1 for anything else. */
    index: number;
    /** A scalar's text, or a summary like `3 items` for a container. */
    preview: string;
    /** Number of direct children; zero for a scalar. */
    childCount: number;
    /** True when the node has children on lines of their own. */
    expandable: boolean;
}

/** Which part of the document to search. */
export type SearchScope = 'all' | 'keys' | 'values';
const SCOPES: readonly SearchScope[] = ['all', 'keys', 'values'];

export interface SearchOptions {
    matchCase?: boolean;
    regex?: boolean;
    scope?: SearchScope;
}

export interface SearchMatch {
    /** 0-based line. */
    line: number;
    /** Character offsets within that line. */
    start: number;
    end: number;
}

export interface SearchResult {
    matches: SearchMatch[];
    /** True when matching stopped at the limit rather than at the end. */
    truncated: boolean;
}

/** Raised when the user's regular expression will not compile. */
export class InvalidPatternError extends Error {}

/**
 * Above this, matching stops and reports what it found.
 *
 * Every match costs memory and there is no use for a hundred thousand of them
 * beyond knowing there are a lot.
 */
export const MATCH_LIMIT = 50_000;

/** Not a line. Returned when a path does not lead anywhere in this document. */
export const NOT_FOUND = -1;

export class PrettyDocument {
    public readonly lineCount: number;
    /** Characters of formatted text. */
    public readonly length: number;
    /** The last line asked about; drawing a row asks about it several times. */
    private latest: { line: number; info: LineInfo } | null = null;
    private released = false;

    constructor(
        public readonly engine: Engine,
        private readonly number: number
    ) {
        this.lineCount = engine.call('line_count', number);
        this.length = engine.call('document_text_len', number);
    }

    /** The number the engine knows this document by. */
    public get id(): number {
        if (this.released) {
            throw new Error('This document has been released.');
        }
        return this.number;
    }

    /** Gives the memory back. The document cannot be read after this. */
    public release(): void {
        if (!this.released && !this.engine.broken) {
            this.engine.call('drop_document', this.number);
        }
        this.released = true;
    }

    /** The whole document, for copying or saving. */
    public toString(): string {
        return this.engine.documentText(this.id, 0, this.length);
    }

    // ------------------------------------------------------------------ lines

    public line(line: number): LineInfo {
        if (this.latest?.line !== line) {
            this.engine.attempt('line', this.id, line);
            const [start, end, depth, kind, foldEnd, childCount, ordinal, parent] =
                this.engine.numbers();
            this.latest = {
                line,
                info: {
                    start,
                    end,
                    depth,
                    kind: kind as LineKind,
                    foldEnd,
                    childCount,
                    ordinal,
                    parent
                }
            };
        }
        return this.latest.info;
    }

    /** The text of one line, without its line break. */
    public lineText(line: number): string {
        const { start, end } = this.line(line);
        return this.engine.documentText(this.id, start, end);
    }

    /** What each part of a line is, for colouring it. */
    public lineSpans(line: number): Span[] {
        this.engine.attempt('line_tokens', this.id, line);
        const numbers = this.engine.numbers();
        const spans: Span[] = [];
        for (let i = 0; i < numbers.length; i += 3) {
            spans.push({
                className: TOKEN_CLASSES[numbers[i]],
                start: numbers[i + 1],
                end: numbers[i + 2]
            });
        }
        return spans;
    }

    public isFoldable(line: number): boolean {
        return this.line(line).foldEnd > 0;
    }

    // ------------------------------------------------------------------ nodes

    /** How many lines are nodes rather than closing brackets. */
    public get nodeCount(): number {
        return this.engine.call('node_count', this.id);
    }

    /** The node on a line. A closing bracket stands for what it closes. */
    public nodeAt(line: number): NodeView {
        this.engine.attempt('node', this.id, line);
        const text = this.engine.text();
        const node = JSON.parse(this.engine.report()) as {
            line: number;
            depth: number;
            type: NodeType;
            key?: string;
            index?: number;
            childCount: number;
            expandable: boolean;
        };
        // The text may have been most of the document.
        this.engine.call('clear_results');
        const container = node.type === 'object' || node.type === 'array';
        return {
            line: node.line,
            depth: node.depth,
            type: node.type,
            key: node.key ?? '',
            indexed: node.index !== undefined,
            index: node.index ?? -1,
            preview: container ? summarise(node.type, node.childCount) : text,
            childCount: node.childCount,
            expandable: node.expandable
        };
    }

    /** The whole subtree on a line as formatted text, with its property name. */
    public subtreeText(line: number): string {
        return this.copied(line, false);
    }

    /** The value on a line as formatted text, without its property name. */
    public valueText(line: number): string {
        return this.copied(line, true);
    }

    private copied(line: number, valueOnly: boolean): string {
        this.engine.attempt('subtree', this.id, line, valueOnly ? 1 : 0);
        const text = this.engine.text();
        this.engine.call('clear_results');
        return text;
    }

    // ------------------------------------------------------------------ paths

    /**
     * The line holding the value at `path`, or `NOT_FOUND`.
     *
     * Whether a segment is a name or a position is decided by what the
     * container actually is: an object with the key `"0"` is a real thing.
     */
    public lineForPath(path: readonly string[]): number {
        // Asked for first: text pushed for nothing would end up in the next document.
        const id = this.id;
        this.engine.pushText(JSON.stringify(path));
        return this.engine.call('line_for_path', id) - 1;
    }

    /** The path of the node on `line`, as segments from the root. */
    public pathForLine(line: number): string[] {
        this.engine.attempt('path_for_line', this.id, line);
        return JSON.parse(this.engine.report()) as string[];
    }

    /** The same path as `$.users[3].email`, the spelling most tools accept. */
    public pathText(line: number): string {
        this.engine.attempt('path_for_line', this.id, line);
        return this.engine.text();
    }

    // ----------------------------------------------------------------- search

    /**
     * Finds every occurrence of `term`, line by line.
     *
     * The results are lines and columns, which stay meaningful whether or not a
     * row happens to be on screen.
     */
    public search(term: string, options: SearchOptions = {}): SearchResult {
        if (!term) {
            return { matches: [], truncated: false };
        }
        const id = this.id;
        this.engine.pushText(term);
        let outcome: number;
        try {
            outcome = this.engine.attempt(
                'search',
                id,
                options.matchCase ? 1 : 0,
                options.regex ? 1 : 0,
                SCOPES.indexOf(options.scope ?? 'all'),
                MATCH_LIMIT
            );
        } catch (error) {
            throw error instanceof EngineRefusal && error.reason === 'bad-pattern'
                ? new InvalidPatternError(error.message)
                : error;
        }

        const numbers = this.engine.numbers();
        this.engine.call('clear_results');
        const matches: SearchMatch[] = [];
        for (let i = 0; i < numbers.length; i += 3) {
            matches.push({ line: numbers[i], start: numbers[i + 1], end: numbers[i + 2] });
        }
        return { matches, truncated: outcome === 2 };
    }

    // ------------------------------------------------------------------ graph

    /** The deepest level a graph can open to and still fit inside `budget`. */
    public depthThatFits(budget: number): number {
        return this.engine.call('depth_that_fits', this.id, budget);
    }
}

function summarise(type: NodeType, childCount: number): string {
    if (childCount === 0) {
        return type === 'array' ? 'empty' : 'no properties';
    }
    if (type === 'array') {
        return `${childCount} item${childCount === 1 ? '' : 's'}`;
    }
    return `${childCount} ${childCount === 1 ? 'property' : 'properties'}`;
}

// -------------------------------------------------------------------- formatting

export interface FormatOutcome {
    doc: PrettyDocument;
    /** Every repair the engine made, in the order they appear in the source. */
    diagnostics: Diagnostic[];
    /** Characters of the source, for reporting its size. */
    sourceLength: number;
}

/**
 * Formats text on this thread, repairing what it can.
 *
 * Broken input is not an error: there is always something to show, and the
 * diagnostics say what had to be done to it. It throws only when the result
 * would not fit in memory or in a string.
 */
export function formatText(text: string, indent = 2): FormatOutcome {
    const engine = engineFor(text.length);
    engine.pushText(text);
    return finishFormat(engine, engine.attempt('format_document', indent, 0));
}

/** Reads what formatting left behind, besides the document. */
export function finishFormat(engine: Engine, doc: number): FormatOutcome {
    const [sourceLength] = engine.numbers();
    const pretty = new PrettyDocument(engine, doc);
    try {
        return { doc: pretty, diagnostics: engine.diagnostics(), sourceLength };
    } catch (error) {
        pretty.release();
        throw error;
    } finally {
        if (!engine.broken) {
            engine.call('clear_results');
        }
    }
}

/** Takes in a document a worker has formatted, into an engine of its own. */
export function adoptDocument(engine: Engine, handover: Handover): PrettyDocument {
    return new PrettyDocument(engine, engine.adopt(handover));
}

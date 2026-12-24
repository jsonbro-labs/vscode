/**
 * The Rust engine, compiled to WebAssembly from `engine/`.
 *
 * Everything that reads, repairs, formats, searches or compares JSON happens in
 * there. This wraps one running instance of it: text goes in, results come out,
 * and a refusal becomes an exception. The classes around it give documents,
 * folds and comparisons the shape the views want.
 *
 * Calls are synchronous once the module has been compiled, which is what lets
 * a view ask for a row while it is drawing one.
 */

import type { Diagnostic } from './diagnostics';

/** What `engine/src/lib.rs` exports. Documents and folds go by number. */
interface Exports {
    memory: WebAssembly.Memory;

    numbers(): number;
    numbers_len(): number;
    text(): number;
    text_len(): number;
    report(): number;
    report_len(): number;
    refusal(): number;
    clear_results(): void;

    piece(bytes: number): number;
    push_utf8(): void;
    push_utf16(): void;

    format_document(indent: number, file: number): number;
    diagnostics(from: number): number;
    read_value(): number;
    drop_document(doc: number): void;
    document_text(doc: number): number;
    document_text_len(doc: number): number;
    line_count(doc: number): number;
    node_count(doc: number): number;
    line(doc: number, line: number): number;
    line_tokens(doc: number, line: number): number;
    node(doc: number, line: number): number;
    path_for_line(doc: number, line: number): number;
    line_for_path(doc: number): number;
    subtree(doc: number, line: number, valueOnly: number): number;
    search(doc: number, matchCase: number, regex: number, scope: number, max: number): number;
    depth_that_fits(doc: number, budget: number): number;

    rows(doc: number, from: number): void;
    arriving_text(units: number): number;
    adopt(lines: number): number;

    new_folds(doc: number, hideClosers: number): number;
    drop_folds(folds: number): void;
    is_collapsed(folds: number, line: number): number;
    visible_count(folds: number): number;
    toggle(folds: number, line: number): number;
    collapse_below_depth(folds: number, depth: number): number;
    expand_all(folds: number): number;
    expose(folds: number, line: number): number;
    line_at(folds: number, row: number): number;
    row_at(folds: number, line: number): number;
    graph(folds: number, budget: number): number;

    new_comparison(): number;
    drop_comparison(comparison: number): void;
    take_side(comparison: number, side: number, indent: number): number;
    compare_sides(comparison: number, strict: number, alignBudget: number): number;
    apply_changes(comparison: number, indent: number): number;
}

type Operation = Exclude<keyof Exports, 'memory'>;

/** Why the engine refused, where a caller acts on it. In the order of `Refusal`. */
export type RefusalReason = 'other' | 'too-large' | 'bad-pattern' | 'too-much-work';
const REASONS: readonly RefusalReason[] = [
    'other',
    'too-large',
    'bad-pattern',
    'too-much-work'
];

/** The engine will not do what it was asked, and is otherwise fine. */
export class EngineRefusal extends Error {
    constructor(
        message: string,
        public readonly reason: RefusalReason
    ) {
        super(message);
    }
}

function describeRefusal(reason: RefusalReason, message: string): string {
    if (reason === 'too-large') {
        return 'The result would be too large to show.';
    }
    return message === 'allocation failed'
        ? 'There is not enough memory for this document.'
        : message;
}

/** Units of text written at a time, so that long text is not held twice. */
const PIECE_UNITS = 1 << 16;

/** A string up to this long is quicker to build from its units than to decode. */
const SHORT_UNITS = 4096;

export class Engine {
    /** After a crash the memory cannot be trusted, so nothing more may run. */
    public broken = false;
    private readonly exports: Exports;
    /** The rows `adopt` is reading, if it is running. */
    private arriving: Uint32Array | null = null;

    private constructor(instantiate: (imports: WebAssembly.Imports) => WebAssembly.Instance) {
        this.exports = instantiate(this.imports()).exports as unknown as Exports;
    }

    /** Starts an instance here and now, which old browsers only allow in a worker. */
    public static start(module: WebAssembly.Module): Engine {
        return new Engine(imports => new WebAssembly.Instance(module, imports));
    }

    /** Starts an instance the way every browser allows on the panel's thread. */
    public static async prepare(module: WebAssembly.Module): Promise<Engine> {
        // The instance needs its imports before there is an engine to serve them.
        let engine: Engine | null = null;
        const instance = await WebAssembly.instantiate(module, {
            env: {
                read_rows: (to: number, from: number, count: number) =>
                    engine?.readRows(to, from, count)
            }
        });
        engine = new Engine(() => instance);
        return engine;
    }

    private imports(): WebAssembly.Imports {
        return {
            env: {
                read_rows: (to: number, from: number, count: number) =>
                    this.readRows(to, from, count)
            }
        };
    }

    private readRows(to: number, from: number, count: number): void {
        if (this.arriving) {
            // An address past 2 GB arrives as a negative number.
            new Uint32Array(this.exports.memory.buffer, to >>> 0, count).set(
                this.arriving.subarray(from, from + count)
            );
        }
    }

    // ---------------------------------------------------------------- calling

    /** Runs an operation that cannot be refused. */
    public call(operation: Operation, ...args: number[]): number {
        if (this.broken) {
            throw new Error('The JSON engine stopped on this document. Format it again.');
        }
        try {
            // Memory addresses and sizes come back signed.
            return (this.exports[operation] as (...args: number[]) => number)(...args) >>> 0;
        } catch (error) {
            this.broken = true;
            console.error(`The JSON engine crashed in ${operation}:`, error);
            throw new Error('The JSON engine ran out of memory or crashed on this document.');
        }
    }

    /** Runs an operation for which zero stands for a refusal, and throws on one. */
    public attempt(operation: Operation, ...args: number[]): number {
        const result = this.call(operation, ...args);
        if (result === 0) {
            const reason = REASONS[this.call('refusal')] ?? 'other';
            throw new EngineRefusal(describeRefusal(reason, this.report()), reason);
        }
        return result;
    }

    // ------------------------------------------------------------------ input

    /** Takes in text, as UTF-16 since it may hold half of a surrogate pair. */
    public pushText(text: string): void {
        for (let from = 0; from < text.length; from += PIECE_UNITS) {
            const length = Math.min(PIECE_UNITS, text.length - from);
            const at = this.call('piece', length * 2);
            // Not a Uint16Array: a piece may start at an odd address.
            const view = new DataView(this.exports.memory.buffer, at, length * 2);
            for (let i = 0; i < length; i++) {
                view.setUint16(i * 2, text.charCodeAt(from + i), true);
            }
            this.call('push_utf16');
        }
    }

    /** Takes in part of a file, which may end in the middle of a character. */
    public pushBytes(bytes: Uint8Array): void {
        const at = this.call('piece', bytes.length);
        new Uint8Array(this.exports.memory.buffer).set(bytes, at);
        this.call('push_utf8');
    }

    /** Leaves numbers for `apply_changes`. */
    public writeNumbers(numbers: readonly number[]): void {
        const at = this.call('piece', numbers.length * 4);
        const view = new DataView(this.exports.memory.buffer, at, numbers.length * 4);
        numbers.forEach((number, i) => view.setUint32(i * 4, number, true));
    }

    // ---------------------------------------------------------------- results

    // Memory may move whenever the engine runs, so each of these looks up where
    // it is, and copies what it finds.

    public numbers(): Uint32Array {
        const [at, length] = [this.call('numbers'), this.call('numbers_len')];
        return new Uint32Array(this.exports.memory.buffer, at, length).slice();
    }

    public text(): string {
        return this.decode(this.call('text'), this.call('text_len'));
    }

    public report(): string {
        const [at, length] = [this.call('report'), this.call('report_len')];
        return new TextDecoder().decode(new Uint8Array(this.exports.memory.buffer, at, length));
    }

    /** The repairs made to the document read last. */
    public diagnostics(): Diagnostic[] {
        const found: Diagnostic[] = [];
        while (this.attempt('diagnostics', found.length) > 1) {
            const kinds = JSON.parse(this.report()) as Pick<
                Diagnostic,
                'kind' | 'severity' | 'message'
            >[];
            const numbers = this.numbers();
            for (let at = 0; at < numbers.length; at += 5) {
                const { kind, severity, message } = kinds[numbers[at]];
                found.push({
                    kind,
                    severity,
                    message,
                    offset: numbers[at + 1],
                    length: numbers[at + 2],
                    line: numbers[at + 3],
                    column: numbers[at + 4]
                });
            }
        }
        return found;
    }

    /** How much memory this has taken. It never gives any back. */
    public get size(): number {
        return this.exports.memory.buffer.byteLength;
    }

    /** Part of a document's text. */
    public documentText(doc: number, start: number, end: number): string {
        return this.decode(this.call('document_text', doc) + start * 2, end - start);
    }

    private decode(at: number, length: number): string {
        const units = new Uint16Array(this.exports.memory.buffer, at, length);
        if (length <= SHORT_UNITS) {
            return String.fromCharCode(...units);
        }
        // Formatted text escapes isolated surrogates, so nothing is replaced here.
        return new TextDecoder('utf-16le', { ignoreBOM: true }).decode(units);
    }

    // ----------------------------------------------------- handing a document over

    /** Copies a document out, for an engine in another thread to adopt. */
    public handOver(doc: number): Handover {
        const units = this.call('document_text_len', doc);
        const at = this.call('document_text', doc);
        const text = new Uint16Array(this.exports.memory.buffer, at, units).slice();

        const lineCount = this.call('line_count', doc);
        const rows = new Uint32Array(lineCount * ROW_NUMBERS);
        for (let line = 0; line < lineCount; ) {
            this.call('rows', doc, line);
            const found = this.numbers();
            rows.set(found, line * ROW_NUMBERS);
            line += found.length / ROW_NUMBERS;
        }
        return { text, rows, lineCount };
    }

    /** Takes a document in from another thread. Returns its number here. */
    public adopt(handover: Handover): number {
        const at = this.call('arriving_text', handover.text.length);
        new Uint16Array(this.exports.memory.buffer, at, handover.text.length).set(handover.text);
        this.arriving = handover.rows;
        try {
            return this.attempt('adopt', handover.lineCount);
        } finally {
            this.arriving = null;
        }
    }
}

/** How many numbers describe a line while a document is handed over. */
const ROW_NUMBERS = 10;

/** A formatted document on its way between two engines of the same build. */
export interface Handover {
    text: Uint16Array;
    rows: Uint32Array;
    lineCount: number;
}

// ------------------------------------------------------------ the panel's engines

/**
 * Documents from about this size on get an engine to themselves.
 *
 * WebAssembly memory only ever grows, and dropping the instance is the one way
 * to give it back. Small documents share one, so typing does not start another
 * on every pause.
 */
const LARGE_UNITS = 1 << 18;

/**
 * The shared engine is replaced once it has grown past this, which one small
 * but very deep document can do. Whatever is still in it keeps it alive.
 */
const SHARED_BYTES = 64 << 20;

let compiled: WebAssembly.Module | null = null;
let shared: Engine | null = null;
/** Started ahead of need, because the panel's thread can only do it asynchronously. */
let spare: Engine | null = null;

/** Uses this module, starting instances of it as they are asked for. */
export function useEngine(module: WebAssembly.Module): void {
    compiled = module;
    shared = null;
    spare = null;
}

/** Compiles the engine and gets it running. Nothing can be read before this. */
export async function loadEngine(bytes: ArrayBuffer): Promise<void> {
    useEngine(await WebAssembly.compile(bytes));
    const compiled = engineModule();
    [shared, spare] = await Promise.all([Engine.prepare(compiled), Engine.prepare(compiled)]);
}

/** The compiled engine, for a worker to start its own instance of. */
export function engineModule(): WebAssembly.Module {
    if (!compiled) {
        throw new Error('The JSON engine has not been loaded.');
    }
    return compiled;
}

/** The engine for a document of this many characters. */
export function engineFor(units: number): Engine {
    if (units >= LARGE_UNITS) {
        const own = takeSpare();
        if (own) {
            return own;
        }
    }
    if (!shared || shared.broken || shared.size > SHARED_BYTES) {
        // Better an oversized one than none, while the next is being started.
        const oversized = shared && !shared.broken ? shared : null;
        shared = takeSpare() ?? oversized ?? startNow();
    }
    return shared;
}

function startNow(): Engine {
    try {
        return Engine.start(engineModule());
    } catch (error) {
        console.error('Could not start the JSON engine:', error);
        throw new Error('The JSON engine is restarting. Try again.');
    }
}

/** An engine nothing else uses, if one is ready. */
export function takeSpare(): Engine | null {
    const taken = spare;
    spare = null;
    void Engine.prepare(engineModule())
        .then(next => (spare ??= next))
        .catch(error => console.error('Could not start another JSON engine:', error));
    return taken;
}

/** Reads any JSON, repairing it as needed, as a plain value. */
export function parseJson(text: string): unknown {
    const engine = engineFor(text.length);
    engine.pushText(text);
    engine.attempt('read_value');
    const value: unknown = JSON.parse(engine.report());
    engine.call('clear_results');
    return value;
}

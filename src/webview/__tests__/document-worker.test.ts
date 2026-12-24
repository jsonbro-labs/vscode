/*
 * The document worker, run for real.
 *
 * What the panel ends up with has to be the document it would have had by
 * formatting the text itself, however the bytes were cut up on the way. The
 * platform's own decoder says what text the bytes stand for.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { PanelToWorker, WorkerToPanel } from '../../shared/worker-messages';
import { Engine, engineModule } from '../engine/engine';
import {
    adoptDocument,
    formatText as formatHere,
    type FormatOutcome,
    type PrettyDocument
} from '../engine/pretty-document';

type Send = (message: PanelToWorker) => void;

const posted: { message: WorkerToPanel; transfer: unknown[] }[] = [];

/** Starts a fresh copy of the worker script, as a new panel would. */
function startWorker(module?: WebAssembly.Module): Send {
    let listener: (event: { data: unknown }) => void = () => undefined;
    (globalThis as Record<string, unknown>).self = {
        addEventListener: (_type: string, added: typeof listener) => (listener = added),
        postMessage: (message: WorkerToPanel, transfer: unknown[]) =>
            posted.push({ message, transfer })
    };
    jest.isolateModules(() => {
        require('../worker/document-worker');
    });
    const send: Send = message => listener({ data: message });
    if (module) {
        send({ command: 'loadEngine', module });
    }
    return send;
}

let worker: Send;

beforeAll(() => {
    worker = startWorker(engineModule());
});

/** Takes in what the worker sent, the way the panel does. */
function received(): FormatOutcome {
    const last = posted[posted.length - 1];
    posted.length = 0;
    if (last?.message.command !== 'done') {
        throw new Error(`not formatted: ${JSON.stringify(last?.message)}`);
    }
    const { handover, diagnostics, sourceLength } = last.message;
    expect(last.transfer).toEqual([handover.text.buffer, handover.rows.buffer]);
    const doc = adoptDocument(Engine.start(engineModule()), handover);
    return { doc, diagnostics, sourceLength };
}

function sendText(text: string, indent = 2): void {
    worker({ id: 1, command: 'formatText', text, indent });
}

function sendFile(bytes: Uint8Array, indent = 2, chunk = 65536): void {
    worker({ id: 1, command: 'readStart', indent });
    for (let at = 0; at < bytes.length; at += chunk) {
        worker({ id: 1, command: 'readChunk', bytes: bytes.slice(at, at + chunk).buffer });
    }
    worker({ id: 1, command: 'readEnd' });
}

/** Everything a view can ask of a document. */
function everything({ doc, diagnostics, sourceLength }: FormatOutcome): unknown {
    return {
        text: doc.toString(),
        nodes: doc.nodeCount,
        lines: Array.from({ length: Math.min(doc.lineCount, 3000) }, (_, line) => [
            doc.line(line),
            doc.lineSpans(line),
            doc.pathForLine(line),
            doc.nodeAt(line)
        ]),
        diagnostics,
        sourceLength
    };
}

/** Compares, then lets go of the shared engine's copy. */
function expectSame(text: string, indent = 2): PrettyDocument {
    const ours = received();
    const theirs = formatHere(text, indent);
    expect(everything(ours)).toEqual(everything(theirs));
    theirs.doc.release();
    return ours.doc;
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('a document formatted in the worker', () => {
    const examples = join(__dirname, '../../../examples');
    const files = readdirSync(examples).filter(name => /json$/.test(name));

    it.each(files)('arrives whole: %s', name => {
        const bytes = Uint8Array.from(readFileSync(join(examples, name)));
        sendFile(bytes);
        expectSame(decode(bytes));
        sendText(decode(bytes));
        expectSame(decode(bytes));
    });

    it.each([
        ['nothing', ''],
        ['white space', ' \n\t'],
        ['a lone scalar', '-0.0'],
        ['empty containers', '{"a":{},"b":[],"c":[[],{}]}'],
        ['repairs', "{a: 'x', b: [1 2,, True], // note\n c: {d: 1,}"],
        ['escaped quotes', '{\\"a\\": \\"b\\"}'],
        ['duplicate and special names', '{"a":1,"a":2,"__proto__":{"x":1},"2":0,"1":0}'],
        ['several roots', '1,{"a":2},[3]'],
        ['numbers', '[1e400,-1e400,1e21,1e-7,0.1,123456789012345678901,0x1F,.5,5.]'],
        ['half a surrogate pair', '["\ud800","\\udc00","\ud83d\ude00"]'],
        ['a byte order mark inside', '["\ufeff"]'],
        ['a very long name', `{"o":{"${'k'.repeat(70000)}":1,"b":2}}`],
        ['deep nesting', '['.repeat(1000) + ']'.repeat(1000)]
    ])('arrives whole: %s', (_name, text) => {
        for (const indent of [1, 2, 8]) {
            sendText(text, indent);
            expectSame(text, indent);
        }
    });

    it('is what JSON.stringify would write, for valid JSON', () => {
        const value = { a: [1, { b: 'é😀\n' }], c: {}, d: [null, true, -1.5e-7] };
        sendFile(encode(JSON.stringify(value)), 4, 3);
        expect(received().doc.toString()).toBe(JSON.stringify(value, null, 4));
    });

    it('survives a byte order mark, bad bytes, and characters cut in two', () => {
        const text = encode('\ufeff{"é":"日本語 😀","x":[1,2]}');
        const damaged = Uint8Array.from([...text, 0xff, 0xe2, 0x82, 0x20, 0xf0, 0x9f, 0x98]);
        for (const chunk of [1, 2, 3, 7, 1000]) {
            for (const bytes of [text, damaged]) {
                sendFile(bytes, 2, chunk);
                expectSame(decode(bytes));
            }
        }
    });

    it('survives bad bytes at random, cut at random', () => {
        // Whole characters, their pieces, and bytes that are never valid.
        const parts = [[0x22], [0x61], [0x2c], [0xc3, 0xa9], [0xe6, 0x97, 0xa5], [0xf0, 0x9f, 0x98, 0x80]]
            .concat([[0xc3], [0xe6, 0x97], [0xf0, 0x9f, 0x98], [0x80], [0xff], [0xc0], [0xed, 0xa0, 0x80]])
            .concat([[0xf4, 0x90, 0x80, 0x80], [0xef, 0xbb, 0xbf], [0xe0, 0x80]]);
        let seed = 7;
        const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
        for (let round = 0; round < 1000; round++) {
            const pieces = Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]);
            const bytes = Uint8Array.from(pieces.flat());
            sendFile(bytes, 2, 1 + next(6));
            expectSame(decode(bytes));
        }
    });

    it('reports any number of repairs', () => {
        const text = '['.padEnd(20_000, ',');
        sendFile(encode(text));
        expectSame(text);
        sendText(text);
        expect(received().diagnostics.length).toBeGreaterThan(19_000);
    });

    it('is given up when its file cannot be read to the end', () => {
        worker({ id: 1, command: 'readStart', indent: 2 });
        worker({ id: 1, command: 'readChunk', bytes: encode('[1,').buffer as ArrayBuffer });
        worker({ id: 1, command: 'readCancel' });
        worker({ id: 1, command: 'readEnd' });
        expect(posted).toHaveLength(0);
    });

    it('survives text long enough to cross in several pieces', () => {
        // Astral characters at every offset, so pieces must avoid cutting one.
        const inner = JSON.stringify(
            Array.from({ length: 60000 }, (_, i) => `${'x'.repeat(i % 5)}😀é日`)
        );
        const large = JSON.stringify([inner, ...Array(6).fill('😀'.repeat(300001))]);
        sendFile(encode(large));
        expectSame(large);
        sendText(large);
        expectSame(large);
    });
});

describe('when a document cannot be formatted', () => {
    const failure = () => {
        const { message } = posted[posted.length - 1];
        posted.length = 0;
        return message;
    };

    it('says so, and is ready for the next one', () => {
        // Indentation alone would make this longer than a string can be.
        sendText('['.repeat(20_000));
        expect(failure()).toEqual({
            id: 1,
            command: 'failed',
            message: 'The result would be too large to show.'
        });
        sendText('[1]');
        expectSame('[1]');
    });

    it.each(['piece', 'push_utf8', 'format_document', 'rows'])('says so when %s crashes', name => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const Real = WebAssembly.Instance;
        const spy = jest.spyOn(WebAssembly, 'Instance').mockImplementation(((
            module: WebAssembly.Module,
            imports: WebAssembly.Imports
        ) => {
            const crash = () => {
                throw new WebAssembly.RuntimeError('unreachable');
            };
            return { exports: { ...new Real(module, imports).exports, [name]: crash } };
        }) as never);
        sendFile(encode('{"é":[1,2,{"b":"日本"}]}'), 2, 4);
        spy.mockRestore();

        expect(failure()).toMatchObject({ id: 1, command: 'failed' });
        // The next document gets an engine of its own.
        sendText('[1]');
        expectSame('[1]');
    });

    it('says so when it was never given the engine', () => {
        const other = startWorker();
        other({ id: 5, command: 'formatText', text: '1', indent: 2 });
        expect(failure()).toEqual({
            id: 5,
            command: 'failed',
            message: 'The JSON engine has not been loaded.'
        });
    });
});

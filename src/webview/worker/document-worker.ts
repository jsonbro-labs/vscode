/**
 * Formats documents too large to format on the panel's thread.
 *
 * The heavy part -- reading, repairing and writing out -- happens here. The
 * finished document is then handed to an engine in the panel, which is where
 * the views ask it for rows.
 */
import { Engine } from '../engine/engine';
import { finishFormat } from '../engine/pretty-document';
import type { PanelToWorker, WorkerToPanel } from '../../shared/worker-messages';
import { warmEngine } from './warm-engine';

/** Just what is used, since the webview is compiled for `dom` and not `webworker`. */
declare const self: {
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    postMessage(message: unknown, transfer?: Transferable[]): void;
};

/**
 * A document on its way in, with an engine to itself: WebAssembly memory only
 * ever grows, and dropping the instance is the one way to give it back.
 */
interface Incoming {
    engine: Engine;
    indent: number;
    bytes: number;
}

const reads = new Map<number, Incoming>();

let compiled: WebAssembly.Module | null = null;

self.addEventListener('message', event => {
    const message = event.data as PanelToWorker;
    try {
        handle(message);
    } catch (error) {
        if (message.command !== 'loadEngine') {
            reads.delete(message.id);
            post({ id: message.id, command: 'failed', message: describe(error) });
        }
    }
});

function handle(message: PanelToWorker): void {
    switch (message.command) {
        case 'loadEngine':
            compiled = message.module;
            warmEngine(compiled);
            return;

        case 'formatText': {
            const engine = startEngine();
            engine.pushText(message.text);
            format(message.id, engine, message.indent, false, message.text.length);
            return;
        }

        case 'readStart':
            reads.set(message.id, { engine: startEngine(), indent: message.indent, bytes: 0 });
            return;

        case 'readChunk': {
            // Decoded as it arrives, so that is done by the time the last of it is.
            const read = reads.get(message.id);
            read?.engine.pushBytes(new Uint8Array(message.bytes));
            if (read) {
                read.bytes += message.bytes.byteLength;
            }
            return;
        }

        case 'readCancel':
            reads.delete(message.id);
            return;

        case 'readEnd': {
            const read = reads.get(message.id);
            if (read) {
                reads.delete(message.id);
                format(message.id, read.engine, read.indent, true, read.bytes);
            }
            return;
        }
    }
}

function startEngine(): Engine {
    if (!compiled) {
        throw new Error('The JSON engine has not been loaded.');
    }
    return Engine.start(compiled);
}

function format(id: number, engine: Engine, indent: number, file: boolean, size: number): void {
    post({ id, command: 'progress', stage: 'formatting', bytes: size });

    const doc = engine.attempt('format_document', indent, file ? 1 : 0);
    const { diagnostics, sourceLength } = finishFormat(engine, doc);
    const handover = engine.handOver(doc);
    post({ id, command: 'done', handover, diagnostics, sourceLength }, [
        handover.text.buffer,
        handover.rows.buffer
    ]);
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : 'Could not read the document';
}

function post(message: WorkerToPanel, transfer: Transferable[] = []): void {
    self.postMessage(message, transfer);
}

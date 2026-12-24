/*
 * Which engine a document goes to, and what is left behind in it.
 *
 * WebAssembly memory never shrinks and one engine serves many documents, so
 * the two ways to go wrong are keeping one that has grown, and letting what
 * one caller left behind reach the next.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Comparison } from '../engine/comparison';
import {
    Engine,
    engineFor,
    engineModule,
    loadEngine,
    parseJson,
    useEngine
} from '../engine/engine';
import { FoldState } from '../engine/folds';
import { formatText } from '../engine/pretty-document';

const spareReady = () => new Promise(resolve => setTimeout(resolve, 50));

/** Chromium 108 allows only asynchronous starts on a page's own thread. */
function refuseToStartNow(): jest.SpyInstance {
    return jest.spyOn(Engine, 'start').mockImplementation(() => {
        throw new RangeError('WebAssembly.Instance is disallowed on the main thread');
    });
}

beforeEach(async () => {
    // As `loadEngine` leaves it: one running, and one more ready.
    useEngine(engineModule());
    engineFor(1);
    await spareReady();
});

afterEach(() => jest.restoreAllMocks());

describe('choosing an engine', () => {
    it('shares one between small documents', () => {
        expect(formatText('[1]').doc.engine).toBe(formatText('[2]').doc.engine);
    });

    it('gives a large document one to itself', () => {
        const small = formatText('[1]').doc;
        const large = formatText(JSON.stringify('x'.repeat(1 << 18))).doc;
        expect(large.engine).not.toBe(small.engine);
        expect(formatText('[2]').doc.engine).toBe(small.engine);
    });

    it('replaces the shared one once a small document has swollen it', async () => {
        const deep = '['.repeat(6000);
        const { left, right } = new Comparison(deep, deep);
        const swollen = left.doc.engine;
        expect(swollen.size).toBeGreaterThan(64 << 20);
        await spareReady();

        expect(formatText('[1]').doc.engine).not.toBe(swollen);
        // What is still in it can be read all the same.
        expect(right.doc.line(5999).depth).toBe(5999);
    });

    it('never has to start one on the spot when one is ready', () => {
        refuseToStartNow();
        expect(formatText('[1]').doc.lineCount).toBe(3);
        expect(formatText('[2]').doc.lineCount).toBe(3);
    });

    it('recovers from a crash, at the latest a moment later', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        refuseToStartNow();
        for (let crash = 0; crash < 2; crash++) {
            const engine = engineFor(1);
            expect(() => engine.call('line_count', 99)).toThrow('crashed');
        }
        expect(() => formatText('[1]')).toThrow('Try again');
        await spareReady();
        expect(formatText('[1]').doc.lineCount).toBe(3);
    });

    it('loads the engine from its file, as the panel does', async () => {
        const file = join(
            __dirname,
            '../../../engine/target/wasm32-unknown-unknown/release/jsonbro_engine.wasm'
        );
        refuseToStartNow();
        await loadEngine(Uint8Array.from(readFileSync(file)).buffer);
        expect(parseJson("{a: 'b',}")).toEqual({ a: 'b' });
        await expect(loadEngine(new ArrayBuffer(8))).rejects.toThrow();
    });
});

describe('a document far longer once it is formatted', () => {
    it('is formatted however often it is asked for', () => {
        // 70 million characters, most of them indentation.
        const text = '['.repeat(60) + '1,'.repeat(570_000) + '1' + ']'.repeat(60);
        for (let time = 0; time < 2; time++) {
            const { doc } = formatText(text);
            expect(doc.length).toBeGreaterThan(64 << 20);
            doc.release();
        }
    });
});

describe('what is left behind', () => {
    it('is nothing, when a released document is asked something', () => {
        const { doc } = formatText('{"a":1}');
        doc.release();
        expect(() => doc.search('zzz')).toThrow('released');
        expect(() => doc.lineForPath(['q'])).toThrow('released');
        expect(formatText('{"b":2}').doc.toString()).toBe('{\n  "b": 2\n}');
    });

    it('is nobody else\'s, when folds or comparisons are released twice', () => {
        const { doc } = formatText('[[1],[2]]');
        const first = new FoldState(doc);
        first.release();
        const second = new FoldState(doc);
        first.release();
        second.collapseAll();
        expect(second.visibleCount).toBe(1);

        const old = new Comparison('1', '2');
        old.release();
        const current = new Comparison('[1]', '[2]');
        old.release();
        expect(current.apply([0])).toBe('[\n  2\n]');
    });
});

describe('numbers that JavaScript rounds', () => {
    it('keep their digits when formatted, compared and applied', () => {
        const text = '[12345678901234567890,0.1000000000000000055,1e400,-1e-400]';
        const { doc, diagnostics } = formatText(text);
        expect(doc.toString().replace(/\s/g, '')).toBe(text);
        expect(diagnostics).toEqual([]);

        const comparison = new Comparison('[9007199254740992,1.0]', '[9007199254740993,1]');
        const [change, ...others] = comparison.changes;
        expect(others).toEqual([]);
        // Text comes in place of a value, and only where it is needed.
        expect(change).toMatchObject({ oldValue: 9007199254740992, newText: '9007199254740993' });
        expect(change).not.toHaveProperty('oldText');
        expect(change).not.toHaveProperty('newValue');
        expect(comparison.apply([0])).toBe('[\n  9007199254740993,\n  1\n]');
    });
});

describe('a comparison too large to list', () => {
    it('is refused, and the next one is not affected', () => {
        const name = 'n'.repeat(1_000_000);
        const side = (value: number) =>
            JSON.stringify({
                [name]: Object.fromEntries(Array.from({ length: 600 }, (_, i) => [i, value]))
            });
        expect(() => new Comparison(side(1), side(2))).toThrow('too large to show');
        expect(new Comparison('1', '2').changes).toHaveLength(1);
    });
});

describe('a heavily damaged document', () => {
    it('reports every one of millions of repairs', () => {
        const repairs = 2_100_000;
        const { doc, diagnostics } = formatText(`[${"'a',".repeat(repairs)}1]`);
        expect(diagnostics).toHaveLength(repairs);
        expect(diagnostics[repairs - 1].offset).toBe(1 + 4 * (repairs - 1));
        doc.release();
    });
});

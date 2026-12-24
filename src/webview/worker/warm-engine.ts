/**
 * Gets the browser to optimise the engine before a real document needs it.
 *
 * WebAssembly starts out compiled quickly rather than well, and is replaced
 * function by function once it has run for a while -- but never in the middle of
 * a call, and a large document is a handful of very long ones. The first would
 * run on the slow code throughout, which costs a 12 MB file 100 ms. A few short
 * runs first cost far less, happen in the worker where nobody waits for them,
 * and their result is shared by every instance of the module, the panel's too.
 */
import { Engine } from '../engine/engine';

export function warmEngine(module: WebAssembly.Module): void {
    const engine = Engine.start(module);
    const sample = new TextEncoder().encode(document(''));
    const [left, right] = [document(''), document('!')];

    for (let run = 0; run < 5; run++) {
        engine.pushBytes(sample);
        const doc = engine.attempt('format_document', 2, 0);
        engine.diagnostics();
        engine.handOver(doc);
        engine.call('drop_document', doc);

        const comparison = engine.call('new_comparison');
        for (const [side, text] of [left, right].entries()) {
            engine.pushText(text);
            engine.call('drop_document', engine.attempt('take_side', comparison, side, 2));
        }
        engine.attempt('compare_sides', comparison, 0, 1_000_000);
        engine.call('drop_comparison', comparison);
    }
}

/** Some of everything common, repairs included. */
function document(change: string): string {
    const rows = Array.from(
        { length: 400 },
        (_, i) =>
            `{"id":${i},"name":"user ${i}\\n${i % 5 === 0 ? change : ''}","on":${i % 2 === 0},` +
            `"score":${i}.5,"tags":["x${i}","\u00e9",null],"at":{"lat":-${i}.25,"empty":{}}}` +
            (i % 8 === 0 ? ` {k: 'v' "n": True,}` : '')
    );
    return `[${rows.join(',')}]`;
}

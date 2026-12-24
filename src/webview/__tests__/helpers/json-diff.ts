/**
 * Comparing and patching plain values with the engine, as the suites phrase it.
 *
 * The engine applies changes by their position in the comparison that found
 * them, so where each one came from is remembered on the side.
 */
import { Comparison, type DiffResult } from '../../engine/comparison';

const origins = new WeakMap<DiffResult, { comparison: Comparison; index: number }>();

/* eslint-disable @typescript-eslint/no-explicit-any */
export const JSONDiff = {
    compareJson(
        oldValue: any,
        newValue: any,
        _path: string[] = [],
        strict = false,
        options: { alignBudget?: number } = {}
    ): DiffResult[] {
        const comparison = new Comparison(JSON.stringify(oldValue), JSON.stringify(newValue), {
            strict,
            ...options
        });
        comparison.changes.forEach((change, index) => origins.set(change, { comparison, index }));
        return comparison.changes;
    },

    applyDiffs(original: any, changes: DiffResult[]): any {
        const found = changes.map(change => origins.get(change)!);
        const text = JSON.stringify(original);
        const comparison = found[0]?.comparison ?? new Comparison(text, text);
        return JSON.parse(comparison.apply(found.map(({ index }) => index)));
    }
};

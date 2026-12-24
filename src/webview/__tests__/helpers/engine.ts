/**
 * Gives every suite the engine, from where `npm run build:engine` leaves it.
 * Loaded by jest.config.js ahead of each one.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import * as util from 'util';
import { useEngine } from '../../engine/engine';

const PATH = join(
    __dirname,
    '../../../../engine/target/wasm32-unknown-unknown/release/jsonbro_engine.wasm'
);

function engineBytes(): ArrayBuffer {
    if (!existsSync(PATH)) {
        throw new Error('The Rust engine is not built. Run: npm run build:engine');
    }
    // Copied into this realm: jsdom has its own ArrayBuffer.
    return Uint8Array.from(readFileSync(PATH)).buffer;
}

// jsdom provides neither, and every browser does.
Object.assign(globalThis, {
    TextDecoder: globalThis.TextDecoder ?? util.TextDecoder,
    TextEncoder: globalThis.TextEncoder ?? util.TextEncoder
});

useEngine(new WebAssembly.Module(engineBytes()));

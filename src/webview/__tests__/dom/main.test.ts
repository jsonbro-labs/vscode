/*
 * Starting the panel: the engine first, and a plain message when there is none.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { mountPanel } from './helpers/fixture';

const FILE = join(
    __dirname,
    '../../../../engine/target/wasm32-unknown-unknown/release/jsonbro_engine.wasm'
);

/** Runs the entry point as a page load would, and waits for it to settle. */
async function open(response: unknown): Promise<jest.Mock> {
    mountPanel('format');
    const postMessage = jest.fn();
    Object.assign(window, {
        acquireVsCodeApi: () => ({ postMessage, getState: () => undefined, setState: jest.fn() })
    });
    (globalThis as Record<string, unknown>).fetch = jest.fn(async () => response);
    jest.isolateModules(() => {
        require('../../main');
    });
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await new Promise(resolve => setTimeout(resolve, 200));
    return postMessage;
}

const engine = () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => Uint8Array.from(readFileSync(FILE)).buffer
});

it('is ready for the host once the engine has loaded', async () => {
    const posted = await open(engine());

    expect(posted).toHaveBeenCalledWith({ command: 'ready' });
    expect(document.querySelector('.startup-failure')).toBeNull();
});

it('says so when the engine cannot be fetched', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const posted = await open({ ok: false, status: 404, statusText: 'Not Found' });
    error.mockRestore();

    expect(posted).not.toHaveBeenCalled();
    const notice = document.querySelector('[role=alert]');
    expect(notice?.textContent).toContain('JSONBro could not start: 404 Not Found');
});

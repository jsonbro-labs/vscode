import { loadEngine } from './engine/engine';
import { Shell } from './shell';

document.addEventListener('DOMContentLoaded', () => {
    // The shell waits for the engine, so that every view can rely on it. The
    // host holds whatever it has to send until the shell says it is ready.
    readEngine()
        .then(loadEngine)
        .then(() => new Shell().start())
        .catch(reportFailure);
});

async function readEngine(): Promise<ArrayBuffer> {
    const response = await fetch(document.body.dataset.engineSrc ?? '');
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
    }
    return response.arrayBuffer();
}

/** Without the engine there is nothing the panel can do, so say so plainly. */
function reportFailure(error: unknown): void {
    console.error('JSONBro could not start:', error);
    const notice = document.createElement('p');
    notice.setAttribute('role', 'alert');
    notice.className = 'startup-failure';
    notice.textContent = `JSONBro could not start: ${
        error instanceof Error ? error.message : 'the engine failed to load'
    }. Try reopening the panel or reinstalling the extension.`;
    document.body.prepend(notice);
}

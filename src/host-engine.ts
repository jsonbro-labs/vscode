/**
 * The JSON engine, for the extension's own side.
 *
 * It is the very file the panels fetch. Here it is only needed to read colour
 * themes, which are JSON with comments, so it is loaded the first time one is.
 */
import * as vscode from 'vscode';
import { loadEngine, parseJson } from './webview/engine/engine';

let loading: Promise<void> | null = null;

/** Gets a reader of JSON that tolerates comments and trailing commas. */
export async function jsonReader(
    extensionUri: vscode.Uri
): Promise<(text: string) => unknown> {
    loading ??= read(extensionUri);
    try {
        await loading;
    } catch (error) {
        // The next one may fare better.
        loading = null;
        throw error;
    }
    return parseJson;
}

async function read(extensionUri: vscode.Uri): Promise<void> {
    const file = vscode.Uri.joinPath(extensionUri, 'out', 'webview', 'engine.wasm');
    const bytes = await vscode.workspace.fs.readFile(file);
    await loadEngine(Uint8Array.from(bytes).buffer);
}

/**
 * Saying so when a pane has fallen behind the input.
 *
 * Formatting, drawing and comparing are all things you ask for rather than
 * things that happen as you type, because running them per keystroke is
 * unaffordable on a large document. The cost of that choice is a pane quietly
 * showing a document one edit out of date, with nothing to say so -- and no way
 * to tell "this is what your JSON looks like" from "this is what it looked
 * like". These are the cases where it now says so.
 */
import { Shell } from '../../shell';
import { mountPanel } from './helpers/fixture';
import { formatText, PrettyDocument } from '../../engine/pretty-document';
import { DocumentWorkerClient } from '../../worker/client';

function start(mode: 'format' | 'diff'): Shell {
    mountPanel(mode);
    const shell = new Shell();
    shell.start();
    return shell;
}

function el<T extends HTMLElement = HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

function type(id: string, value: string): void {
    const field = el<HTMLTextAreaElement>(id);
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Whether a pane is currently admitting to a problem, and which. */
const flagOn = (panelId: string) => el(panelId).dataset.flag ?? null;
const badge = (id: string) => el<HTMLButtonElement>(id);
const badgeText = (id: string) => badge(id).querySelector('.pane__flag-text')?.textContent;

describe('the formatted output', () => {
    let shell: Shell;

    beforeEach(() => {
        jest.useFakeTimers();
        shell = start('format');
    });

    afterEach(() => jest.useRealTimers());

    it('says nothing before anything has been formatted', () => {
        type('input', '{"a":1}');

        expect(badge('output-flag').hidden).toBe(true);
        expect(flagOn('output-panel')).toBeNull();
    });

    it('admits it is behind once the input changes under it', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        expect(badge('output-flag').hidden).toBe(true);

        type('input', '{"a":2}');

        expect(badge('output-flag').hidden).toBe(false);
        expect(badgeText('output-flag')).toBe('Out of date');
        expect(flagOn('output-panel')).toBe('stale');
    });

    it('explains what to do about it, and how to do it from the keyboard', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        type('input', '{"a":2}');

        expect(badge('output-flag').dataset.tip).toContain('Format it again');
        expect(badge('output-flag').dataset.tipKey).toBe('mod+enter');
    });

    /* The badge is the remedy, not just the diagnosis. */
    it('formats when the badge itself is pressed', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        type('input', '{"second":2}');

        badge('output-flag').click();

        expect(el('output').textContent).toContain('second');
        expect(badge('output-flag').hidden).toBe(true);
    });

    it('comes down when the output is brought up to date the usual way', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        type('input', '{"a":2}');
        el('action-btn').click();

        expect(badge('output-flag').hidden).toBe(true);
        expect(flagOn('output-panel')).toBeNull();
    });

    /*
     * The input box is shared with the visual view, whose own rebuild listener
     * used to fire here too -- quietly reformatting on every pause in typing,
     * which is exactly the per-keystroke cost the design avoids, and which made
     * the Format button look like it did nothing.
     */
    it('does not reformat itself while the reader types', () => {
        type('input', '{"a":1}');
        el('action-btn').click();

        type('input', '{"different":true}');
        jest.advanceTimersByTime(2000);

        expect(el('output').textContent).not.toContain('different');
        expect(badge('output-flag').hidden).toBe(false);
    });
});

describe('the picture', () => {
    let shell: Shell;

    beforeEach(() => {
        jest.useFakeTimers();
        shell = start('format');
    });

    afterEach(() => jest.useRealTimers());

    /*
     * The case that prompted this: edit in the Format tab, switch to Visual,
     * and the picture is of the previous document. It used to say nothing.
     */
    it('admits it is behind after the document is edited in another tab', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        el('visual-mode').click();
        expect(badge('visual-flag').hidden).toBe(true);

        el('format-mode').click();
        type('input', '{"a":2}');
        el('visual-mode').click();

        expect(badge('visual-flag').hidden).toBe(false);
        expect(badgeText('visual-flag')).toBe('Out of date');
        expect(flagOn('visual-panel')).toBe('stale');
    });

    it('redraws when the badge is pressed, and takes it down', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        el('visual-mode').click();
        el('format-mode').click();
        type('input', '{"second":2}');
        el('visual-mode').click();

        badge('visual-flag').click();

        expect(document.querySelector('#tree-output')?.textContent).toContain('second');
        expect(badge('visual-flag').hidden).toBe(true);
    });

    /* Typing in this mode rebuilds on its own, so there is nothing to admit. */
    it('stays quiet while it is the view being typed into', () => {
        type('input', '{"a":1}');
        el('action-btn').click();
        el('visual-mode').click();

        type('input', '{"a":2}');
        jest.advanceTimersByTime(1000);

        expect(badge('visual-flag').hidden).toBe(true);
        expect(document.querySelector('#tree-output')?.textContent).toContain('a');
    });
});

describe('the list of changes', () => {
    beforeEach(() => start('diff'));

    it('says nothing before anything has been compared', () => {
        type('left-json', '{"a":1}');

        expect(badge('diff-flag').hidden).toBe(true);
    });

    it('admits it is behind once either side is edited', () => {
        type('left-json', '{"a":1}');
        type('right-json', '{"a":2}');
        el('action-btn').click();
        expect(badge('diff-flag').hidden).toBe(true);

        type('right-json', '{"a":3}');

        expect(badge('diff-flag').hidden).toBe(false);
        expect(flagOn('diff-result-panel')).toBe('stale');
        expect(badge('diff-flag').dataset.tip).toContain('Compare them again');
    });

    it('compares again when the badge is pressed', () => {
        type('left-json', '{"a":1}');
        type('right-json', '{"a":2}');
        el('action-btn').click();
        type('right-json', '{"a":3}');

        badge('diff-flag').click();

        expect(badge('diff-flag').hidden).toBe(true);
        expect(el('diff-output').textContent).toContain('3');
    });
});

describe('the original, once changes have been applied to it', () => {
    beforeEach(() => start('diff'));

    const applyOne = () => {
        const apply = document.querySelector<HTMLElement>('.diff-item .apply-diff-btn');
        apply?.click();
        return apply !== null;
    };

    it('says nothing while every change is still pending', () => {
        type('left-json', '{"a":1}');
        type('right-json', '{"a":2}');
        el('action-btn').click();

        expect(badge('left-json-flag').hidden).toBe(true);
    });

    /*
     * Applying rewrites the original pane in place. Until it is saved, that
     * rewritten document exists nowhere but this panel.
     */
    it('says the original now holds changes that are saved nowhere', () => {
        type('left-json', '{"a":1}');
        type('right-json', '{"a":2}');
        el('action-btn').click();

        expect(applyOne()).toBe(true);

        expect(badge('left-json-flag').hidden).toBe(false);
        expect(badgeText('left-json-flag')).toBe('Unsaved');
        expect(flagOn('left-json-panel')).toBe('unsaved');
    });

    it('takes it back when the change is undone', () => {
        type('left-json', '{"a":1}');
        type('right-json', '{"a":2}');
        el('action-btn').click();
        applyOne();

        document.querySelector<HTMLElement>('.diff-item .undo-diff-btn')?.click();

        expect(badge('left-json-flag').hidden).toBe(true);
    });

    it('says it after applying every change at once', () => {
        type('left-json', '{"a":1,"b":1}');
        type('right-json', '{"a":2,"b":2}');
        el('action-btn').click();
        el('apply-all-diffs').click();

        expect(badge('left-json-flag').hidden).toBe(false);
        expect(flagOn('left-json-panel')).toBe('unsaved');
    });

    it('forgets it when the original is replaced outright', () => {
        type('left-json', '{"a":1}');
        type('right-json', '{"a":2}');
        el('action-btn').click();
        applyOne();

        el('clear-left-json').click();

        expect(badge('left-json-flag').hidden).toBe(true);
    });
});

/* Repairs mean almost everything can be formatted. What cannot must not leave
   the previous document looking like the answer. */
describe('a document that cannot be formatted', () => {
    const tooLarge = '['.repeat(20_000);
    const status = () => el('status-left').textContent;

    beforeEach(() => {
        jest.useFakeTimers();
        start('format');
        type('input', '{"old":1}');
        el('action-btn').click();
    });

    afterEach(() => jest.useRealTimers());

    it('leaves the output marked as out of date', () => {
        type('input', tooLarge);
        el('action-btn').click();

        expect(status()).toContain('too large to show');
        expect(flagOn('output-panel')).toBe('stale');
        expect(el('output').textContent).toContain('"old"');
    });

    it('says so in the visual view too', () => {
        el('visual-mode').click();
        type('input', tooLarge);
        jest.runOnlyPendingTimers();

        expect(status()).toContain('too large to show');
        expect(flagOn('visual-panel')).toBe('stale');
    });

    it('is forgotten once the next one works', () => {
        type('input', tooLarge);
        el('action-btn').click();
        type('input', '{"new":2}');
        el('action-btn').click();

        expect(flagOn('output-panel')).toBeNull();
        expect(el('output').textContent).toContain('"new"');
    });
});

describe('a failure, wherever the reader goes next', () => {
    const tooLarge = '['.repeat(20_000);
    const status = () => el('status-left').textContent;
    const fromHost = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));
    const settled = () => new Promise(resolve => setTimeout(resolve, 0));

    afterEach(() => jest.restoreAllMocks());

    /** Opens a file whose text is `text`, or one that cannot be read. */
    async function open(text: string | null): Promise<jest.SpyInstance> {
        const read = jest
            .spyOn(DocumentWorkerClient.prototype, 'formatUrl')
            .mockImplementation(async () => {
                if (text === null) {
                    throw new Error('Could not read the file (404)');
                }
                return formatText(text);
            });
        fromHost({ command: 'openUrl', url: 'file.json', label: 'file.json' });
        await settled();
        return read;
    }

    it('is forgotten once a file opens', async () => {
        start('format');
        type('input', '{"old":1}');
        el('action-btn').click();
        await open(null);
        expect(flagOn('output-panel')).toBe('stale');

        await open('{"file":2}');
        expect(flagOn('output-panel')).toBeNull();
        expect(el('output').textContent).toContain('"file"');
    });

    it.each(['output-flag', 'visual-flag', 'action-btn'])(
        'to open a file is put right by opening it again, from %s',
        async flag => {
            start('format');
            type('input', '{"old":1}');
            el('action-btn').click();
            await open(null);
            await open(null);

            jest.restoreAllMocks();
            const read = jest
                .spyOn(DocumentWorkerClient.prototype, 'formatUrl')
                .mockImplementation(async () => formatText('{"file":2}'));
            badge(flag).click();
            await settled();

            expect(read).toHaveBeenCalledTimes(1);
            expect(el('output').textContent).toContain('"file"');
            expect(flagOn('output-panel')).toBeNull();
            expect(flagOn('visual-panel')).toBeNull();
        }
    );

    it('to open one file does not get in the way of the next', async () => {
        start('format');
        type('input', '{"old":1}');
        el('action-btn').click();
        await open(null);
        el('visual-mode').click();
        expect(flagOn('visual-panel')).toBe('stale');

        let arrive: () => void = () => undefined;
        const read = jest
            .spyOn(DocumentWorkerClient.prototype, 'formatUrl')
            .mockImplementation(
                () =>
                    new Promise(resolve => {
                        arrive = () => resolve(formatText('{"next":2}'));
                    })
            );
        fromHost({ command: 'openUrl', url: 'next.json', label: 'next.json' });
        // Panels from earlier tests heard it too.
        read.mockClear();
        el('visual-mode').click();
        expect(flagOn('visual-panel')).toBeNull();
        expect(status()).not.toContain('404');

        // Typed and taken back, which rebuilds after a pause.
        type('input', 'x');
        type('input', '');
        await new Promise(resolve => setTimeout(resolve, 400));
        arrive();
        await settled();

        expect(read).not.toHaveBeenCalled();
        expect(el('output').textContent).toContain('"next"');
    });

    it('to open a file is not tried again once the panel is cleared', async () => {
        start('format');
        const read = await open(null);
        read.mockClear();
        el('clear').click();
        el('visual-mode').click();
        el('action-btn').click();
        type('input', 'x');
        type('input', '');
        await new Promise(resolve => setTimeout(resolve, 400));

        expect(read).not.toHaveBeenCalled();
        expect(status()).toBe('');
    });

    it('leaves nothing behind once the panel is cleared', () => {
        start('format');
        type('input', '{"old":1}');
        el('action-btn').click();
        type('input', tooLarge);
        el('action-btn').click();
        el('clear').click();

        expect(flagOn('output-panel')).toBeNull();
        expect(flagOn('visual-panel')).toBeNull();
        expect(status()).toBe('');
    });

    it.each([
        ['nothing', ''],
        ['an older document', '{"old":1}']
    ])('is still said in the visual view with %s on show', (_, before) => {
        start('format');
        if (before) {
            type('input', before);
            el('action-btn').click();
        }
        type('input', tooLarge);
        el('action-btn').click();

        el('visual-mode').click();
        expect(status()).toContain('too large to show');
        document.querySelector<HTMLElement>('[data-visual-shape="graph"]')?.click();
        expect(status()).toContain('too large to show');
        el('format-mode').click();
        el('visual-mode').click();
        expect(status()).toContain('too large to show');
    });

    it('does not leave the old document under the name of a new one in a comparison', () => {
        start('diff');
        fromHost({ command: 'loadDiffSide', side: 'left', json: '{"old":1}', label: 'a.json' });
        expect(el('left-json-panel').dataset.view).toBe('view');

        fromHost({ command: 'loadDiffSide', side: 'left', json: tooLarge, label: 'b.json' });
        expect(el('left-json-panel').dataset.view).toBe('edit');
        expect(el('left-json-view').textContent).not.toContain('old');
        expect(el('left-json-meta').textContent).toBe('');
        expect(el<HTMLTextAreaElement>('left-json').value).toBe(tooLarge);
        expect(status()).toContain('too large to show');
    });

    it('releases both documents of a comparison that cannot be shown', () => {
        start('diff');
        type('left-json', '1');
        type('right-json', '2');
        const release = jest.spyOn(PrettyDocument.prototype, 'release');
        jest.spyOn(PrettyDocument.prototype, 'toString').mockImplementation(() => {
            throw new Error('no room');
        });
        el('action-btn').click();

        expect(release).toHaveBeenCalledTimes(2);
        expect(el('diff-output').textContent).toContain('no room');
    });
});

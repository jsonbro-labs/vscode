/**
 * Drawing the list of changes a comparison found.
 *
 * The engine finds the changes and applies them; this only turns them into
 * markup.
 */
import type { DiffResult } from './engine/comparison';

export class JSONDiff {
    /**
     * Renders an already-computed diff as HTML.
     */
    static renderDiffs(diffs: DiffResult[]): string {
        try {
            if (diffs.length === 0) {
                return `<div class="diff-result no-changes">
                    <span class="codicon codicon-check-all" aria-hidden="true"></span>
                    <span>No differences — the documents are identical.</span>
                </div>`;
            }

            return `<div class="diff-result"><div class="diff-items">${diffs.map((diff, index) => this.renderDiffItem(diff, index)).join('')}</div></div>`;
        } catch (error) {
            return `<div class="diff-error">Error generating diff: ${error instanceof Error ? error.message : 'Unknown error'}</div>`;
        }
    }

    /**
     * The apply/reject/undo controls attached to a change.
     */
    private static renderDiffActions(applyTitle: string): string {
        const button = (cls: string, icon: string, title: string, hidden = false) =>
            `<button class="diff-action-btn ${cls}" type="button" data-tip="${title}" aria-label="${title}"${
                hidden ? ' hidden' : ''
            }><span class="codicon codicon-${icon}" aria-hidden="true"></span></button>`;

        return `<div class="diff-item-actions">
                                ${button('apply-diff-btn', 'check', applyTitle)}
                                ${button('reject-diff-btn', 'close', 'Reject this change')}
                                ${button('undo-diff-btn', 'discard', 'Undo', true)}
                            </div>`;
    }

    /**
     * Renders a single change.
     *
     * The data-* attributes are the contract the view reads back when the user
     * applies or reverts a change, so they belong on the outer element.
     */
    private static renderDiffItem(diff: DiffResult, index: number): string {
        const attrs = [
            `data-diff-id="diff-${index}"`,
            `data-diff-type="${diff.type}"`,
            `data-state="pending"`,
            `data-diff-path="${this.escapeHtml(JSON.stringify(diff.path))}"`
        ];
        const newText = diff.newText ?? JSON.stringify(diff.newValue);
        if (newText !== undefined) {
            attrs.push(`data-diff-value="${this.escapeHtml(newText)}"`);
        }
        const oldText = diff.oldText ?? JSON.stringify(diff.oldValue);
        if (oldText !== undefined) {
            attrs.push(`data-diff-old-value="${this.escapeHtml(oldText)}"`);
        }
        // Carried through the DOM because the view reads changes back off it
        // when applying them, and both are needed to target the right slot.
        if (diff.kinds) {
            attrs.push(`data-diff-kinds="${this.escapeHtml(JSON.stringify(diff.kinds))}"`);
        }
        if (diff.arrayAnchor !== undefined) {
            attrs.push(`data-diff-anchor="${diff.arrayAnchor}"`);
        }

        const glyphs: Record<string, string> = {
            added: 'diff-added',
            removed: 'diff-removed',
            modified: 'diff-modified'
        };
        const glyph = glyphs[diff.type] ?? 'circle-filled';

        const applyTitle =
            diff.type === 'removed'
                ? 'Apply this change (remove the property)'
                : 'Apply this change to the original';

        return `<div class="diff-item diff-${diff.type}" ${attrs.join(' ')}>
                    <span class="codicon codicon-${glyph} diff-item__glyph" aria-hidden="true"></span>
                    <div class="diff-item-header">
                        ${this.renderPath(diff.path)}
                        ${this.renderChange(diff)}
                    </div>
                    ${this.renderDiffActions(applyTitle)}
                </div>`;
    }

    /**
     * The path as breadcrumb segments with the leaf emphasised.
     *
     * A dotted path became unreadable once nesting got deep, and array indices
     * were indistinguishable from object keys.
     */
    private static renderPath(path: string[]): string {
        if (path.length === 0) {
            return '<span class="diff-path"><span class="diff-path__leaf">root</span></span>';
        }

        const separator = '<span class="diff-path__sep" aria-hidden="true">›</span>';
        const parts = path.map((segment, i) => {
            const isIndex = /^\d+$/.test(segment);
            const classes = [
                i === path.length - 1 ? 'diff-path__leaf' : 'diff-path__segment',
                isIndex ? 'diff-path__index' : ''
            ]
                .filter(Boolean)
                .join(' ');
            const text = isIndex ? `[${segment}]` : this.escapeHtml(segment);
            return `<span class="${classes}">${text}</span>`;
        });

        return `<span class="diff-path">${parts.join(separator)}</span>`;
    }

    /** The old and/or new value carried by a change. */
    private static renderChange(diff: DiffResult): string {
        const oldValue = `<span class="diff-value old-value">${this.formatValue(diff.oldValue, diff.oldText)}</span>`;
        const newValue = `<span class="diff-value new-value">${this.formatValue(diff.newValue, diff.newText)}</span>`;

        switch (diff.type) {
            case 'added':
                return `<span class="diff-inline-change">${newValue}</span>`;
            case 'removed':
                return `<span class="diff-inline-change">${oldValue}</span>`;
            default:
                return `<span class="diff-inline-change">${oldValue}<span class="codicon codicon-arrow-right diff-arrow" aria-hidden="true"></span>${newValue}</span>`;
        }
    }

    /**
     * Formats a value for display in diff, or the text there is instead of one
     * that JavaScript would round.
     */
    private static formatValue(value: any, text?: string): string {
        if (text !== undefined) {
            // Good enough for telling what it is and counting what it holds.
            value = JSON.parse(text);
        }
        if (value === null) return 'null';
        if (value === undefined) return 'undefined';
        if (typeof value === 'string') {
            const escaped = this.escapeHtml(value);
            // Truncate long strings for compact display
            if (escaped.length > 60) {
                const fullValue = this.escapeHtml(JSON.stringify(value));
                return `<span class="expandable-value" data-full="${fullValue}" data-tip="Click to expand">"${escaped.substring(0, 57)}..."</span>`;
            }
            return `"${escaped}"`;
        }
        if (typeof value === 'object') {
            try {
                const jsonStr = text ?? JSON.stringify(value);
                // For compact display, use single line for small objects
                if (jsonStr.length <= 80) {
                    return this.escapeHtml(jsonStr);
                }
                // For larger objects, show a summary
                const fullValue = this.escapeHtml(text ?? JSON.stringify(value, null, 2));
                if (Array.isArray(value)) {
                    return `<span class="expandable-value" data-full="${fullValue}" data-tip="Click to expand">[Array with ${value.length} items]</span>`;
                } else {
                    const keys = Object.keys(value);
                    return `<span class="expandable-value" data-full="${fullValue}" data-tip="Click to expand">{Object with ${keys.length} properties}</span>`;
                }
            } catch {
                return '[Object]';
            }
        }
        const digits = this.escapeHtml(text ?? String(value));
        if (digits.length > 60) {
            return `<span class="expandable-value" data-full="${digits}" data-tip="Click to expand">${digits.substring(0, 57)}...</span>`;
        }
        return digits;
    }

    /**
     * Escapes HTML characters
     */
    private static escapeHtml(text: string): string {
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
}

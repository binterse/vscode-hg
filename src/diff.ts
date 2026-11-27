import { TextDocument, Range, Selection } from "vscode";
import { ILineAnnotation } from "./hg";

export interface LineChange {
    readonly originalStartLineNumber: number;
    readonly originalEndLineNumber: number;
    readonly modifiedStartLineNumber: number;
    readonly modifiedEndLineNumber: number;
}

export function applyLineChanges(
    original: TextDocument,
    modified: TextDocument,
    diffs: LineChange[]
): string {
    const result: string[] = [];
    let currentLine = 0;

    for (const diff of diffs) {
        const isInsertion = diff.originalEndLineNumber === 0;
        const isDeletion = diff.modifiedEndLineNumber === 0;

        let endLine = isInsertion
            ? diff.originalStartLineNumber
            : diff.originalStartLineNumber - 1;
        let endCharacter = 0;

        // if this is a deletion at the very end of the document,then we need to account
        // for a newline at the end of the last line which may have been deleted
        // https://github.com/Microsoft/vscode/issues/59670
        if (isDeletion && diff.originalStartLineNumber === original.lineCount) {
            endLine -= 1;
            endCharacter = original.lineAt(endLine).range.end.character;
        }

        result.push(
            original.getText(new Range(currentLine, 0, endLine, endCharacter))
        );

        if (!isDeletion) {
            let fromLine = diff.modifiedStartLineNumber - 1;
            let fromCharacter = 0;

            // if this is an insertion at the very end of the document,
            // then we must start the next range after the last character of the
            // previous line, in order to take the correct eol
            if (
                isInsertion &&
                diff.originalStartLineNumber === original.lineCount
            ) {
                fromLine -= 1;
                fromCharacter = modified.lineAt(fromLine).range.end.character;
            }

            result.push(
                modified.getText(
                    new Range(
                        fromLine,
                        fromCharacter,
                        diff.modifiedEndLineNumber,
                        0
                    )
                )
            );
        }

        currentLine = isInsertion
            ? diff.originalStartLineNumber
            : diff.originalEndLineNumber;
    }

    result.push(
        original.getText(new Range(currentLine, 0, original.lineCount, 0))
    );

    return result.join("");
}

// Apply diffs to line annotations to reflect uncommitted changes.
export function applyLineChangesToAnnotations(
    original: ILineAnnotation[],
    diffs: LineChange[]
): ILineAnnotation[] {
    const result: ILineAnnotation[] = [];
    let currentLine = 0;

    for (const diff of diffs) {
        const isInsertion = diff.originalEndLineNumber === 0;
        const isDeletion = diff.modifiedEndLineNumber === 0;

        let endLine = isInsertion
            ? diff.originalStartLineNumber
            : diff.originalStartLineNumber - 1;

        // if this is a deletion at the very end of the document,then we need to account
        // for a newline at the end of the last line which may have been deleted
        // https://github.com/Microsoft/vscode/issues/59670
        if (isDeletion && diff.originalStartLineNumber === original.length) {
            endLine -= 1;
        }

        result.push(...original.slice(currentLine, endLine));

        if (!isDeletion) {
            const fromLine = diff.modifiedStartLineNumber - 1;

            // if this is an insertion at the very end of the document,
            // then we must start the next range after the last character of the
            // previous line, in order to take the correct eol
            // if (
            //     isInsertion &&
            //     diff.originalStartLineNumber === original.length
            // ) {
            //     fromLine -= 1;
            //     fromCharacter = modified.lineAt(fromLine).range.end.character;
            // }

            result.push(
                ...new Array<ILineAnnotation>(
                    diff.modifiedEndLineNumber - fromLine
                ).fill({
                    hash: "ffffffffffff",
                    user: "You",
                    date: undefined,
                    description: "Uncommitted changes",
                } as ILineAnnotation)
            );
        }

        currentLine = isInsertion
            ? diff.originalStartLineNumber
            : diff.originalEndLineNumber;
    }

    result.push(...original.slice(currentLine, original.length));

    return result;
}

/*
 * Selection-to-hunk mapping, ported from the built-in Git extension
 * (extensions/git/src/staging.ts, MIT, (c) Microsoft Corporation).
 * Selects the diff hunks (or line ranges inside hunks) covered by the
 * user's editor selections, so partial staging and unstaging can work
 * on exactly what is selected.
 */

export function toLineRanges(
    selections: readonly Selection[],
    textDocument: TextDocument
): Range[] {
    const lineRanges = selections.map((s) => {
        const startLine = textDocument.lineAt(s.start.line);
        const endLine = textDocument.lineAt(s.end.line);
        return new Range(startLine.range.start, endLine.range.end);
    });

    lineRanges.sort((a, b) => a.start.line - b.start.line);

    const result = lineRanges.reduce((result, l) => {
        if (result.length === 0) {
            result.push(l);
            return result;
        }

        const [last, ...rest] = result;
        const intersection = l.intersection(last);

        if (intersection) {
            return [intersection, ...rest];
        }

        if (l.start.line === last.end.line + 1) {
            const merge = new Range(last.start, l.end);
            return [merge, ...rest];
        }

        return [l, ...result];
    }, [] as Range[]);

    result.reverse();

    return result;
}

export function getModifiedRange(
    textDocument: TextDocument,
    diff: LineChange
): Range {
    if (diff.modifiedEndLineNumber === 0) {
        if (diff.modifiedStartLineNumber === 0) {
            return new Range(
                textDocument.lineAt(diff.modifiedStartLineNumber).range.end,
                textDocument.lineAt(diff.modifiedStartLineNumber).range.start
            );
        } else if (textDocument.lineCount === diff.modifiedStartLineNumber) {
            return new Range(
                textDocument.lineAt(diff.modifiedStartLineNumber - 1).range
                    .end,
                textDocument.lineAt(diff.modifiedStartLineNumber - 1).range
                    .end
            );
        } else {
            return new Range(
                textDocument.lineAt(diff.modifiedStartLineNumber - 1).range
                    .end,
                textDocument.lineAt(diff.modifiedStartLineNumber).range.start
            );
        }
    } else {
        return new Range(
            textDocument.lineAt(diff.modifiedStartLineNumber - 1).range
                .start,
            textDocument.lineAt(diff.modifiedEndLineNumber - 1).range.end
        );
    }
}

export function intersectDiffWithRange(
    textDocument: TextDocument,
    diff: LineChange,
    range: Range
): LineChange | null {
    const modifiedRange = getModifiedRange(textDocument, diff);
    const intersection = range.intersection(modifiedRange);

    if (!intersection) {
        return null;
    }

    if (diff.modifiedEndLineNumber === 0) {
        return diff;
    } else {
        const modifiedStartLineNumber = intersection.start.line + 1;
        const modifiedEndLineNumber = intersection.end.line + 1;

        // heuristic: same number of lines on both sides, let's assume
        // line by line
        if (
            diff.originalEndLineNumber - diff.originalStartLineNumber ===
            diff.modifiedEndLineNumber - diff.modifiedStartLineNumber
        ) {
            const delta = modifiedStartLineNumber - diff.modifiedStartLineNumber;
            const length = modifiedEndLineNumber - modifiedStartLineNumber;

            return {
                originalStartLineNumber: diff.originalStartLineNumber + delta,
                originalEndLineNumber:
                    diff.originalStartLineNumber + delta + length,
                modifiedStartLineNumber,
                modifiedEndLineNumber,
            };
        } else {
            return {
                originalStartLineNumber: diff.originalStartLineNumber,
                originalEndLineNumber: diff.originalEndLineNumber,
                modifiedStartLineNumber,
                modifiedEndLineNumber,
            };
        }
    }
}

export function compareLineChanges(a: LineChange, b: LineChange): number {
    let result = a.modifiedStartLineNumber - b.modifiedStartLineNumber;

    if (result !== 0) {
        return result;
    }

    result = a.modifiedEndLineNumber - b.modifiedEndLineNumber;

    if (result !== 0) {
        return result;
    }

    result = a.originalStartLineNumber - b.originalStartLineNumber;

    if (result !== 0) {
        return result;
    }

    return a.originalEndLineNumber - b.originalEndLineNumber;
}

import { DiffComputer, IDiffComputerOpts } from "vscode-diff";

/**
 * Compute the line changes between two text documents using the same
 * algorithm the diff editor itself uses (vscode-diff).
 */
export function computeLineChanges(
    original: TextDocument,
    modified: TextDocument
): LineChange[] {
    const originalLines = original.getText().split("\n");
    const modifiedLines = modified.getText().split("\n");
    const options: IDiffComputerOpts = {
        shouldPostProcessCharChanges: false,
        shouldIgnoreTrimWhitespace: true,
        shouldMakePrettyDiff: false,
        shouldComputeCharChanges: false,
        maxComputationTime: 0,
    };
    const diffComputer = new DiffComputer(originalLines, modifiedLines, options);
    return diffComputer.computeDiff().changes;
}

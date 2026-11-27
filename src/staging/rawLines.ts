/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Björn Wallbäck. All rights reserved.
 *  Original Copyright (c) Ben Crowl / Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { LineChange } from "../diff";

/**
 * Byte-true staging materialization.
 *
 * The Git extension rebuilds selected staged content from TextDocuments,
 * whose text is EOL-normalized; committing that would rewrite line endings
 * and risk encoding damage. We apply the same line-change algorithm at the
 * raw-byte level instead: bytes outside the selected hunks are copied
 * verbatim, so the staged blob preserves the file's real EOLs and encoding.
 *
 * LineChange semantics (as produced by vscode-diff / the diff editor):
 * - numbers are 1-based line numbers on each side.
 * - originalEndLineNumber === 0: pure insertion; the inserted lines land
 *   BEFORE original line originalStartLineNumber.
 * - modifiedEndLineNumber === 0: pure deletion of original lines
 *   originalStart..originalEnd.
 */

const CR = 0x0d;
const LF = 0x0a;

/** A line's bytes without its terminator, plus the terminator bytes. */
interface RawLine {
    text: Buffer;
    eol: Buffer | null; // null for the final line lacking a terminator
}

export class RawLines {
    readonly lines: RawLine[];

    constructor(bytes: Buffer) {
        this.lines = splitRawLines(bytes);
    }

    get count(): number {
        return this.lines.length;
    }

    lineAt(number1: number): RawLine | undefined {
        return this.lines[number1 - 1];
    }

    static join(lines: RawLine[]): Buffer {
        return Buffer.concat(
            lines.map((l) =>
                l.eol ? Buffer.concat([l.text, l.eol]) : l.text
            )
        );
    }
}

function splitRawLines(bytes: Buffer): RawLine[] {
    const lines: RawLine[] = [];
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === LF || b === CR) {
            let eolEnd = i + 1;
            if (b === CR && eolEnd < bytes.length && bytes[eolEnd] === LF) {
                eolEnd++;
            }
            lines.push({
                text: bytes.slice(start, i),
                eol: bytes.slice(i, eolEnd),
            });
            start = eolEnd;
            i = eolEnd - 1; // skip past a consumed \r\n pair
        }
    }
    if (start < bytes.length || lines.length === 0) {
        if (bytes.length === 0) {
            // empty file: no lines (matches VS Code's lineCount 1 only for
            // "\n"-less empty docs; treat as one empty line to stay faithful)
            lines.push({ text: Buffer.alloc(0), eol: null });
        } else {
            lines.push({ text: bytes.slice(start), eol: null });
        }
    }
    return lines;
}

/**
 * Faithful raw-bytes port of the Git extension's applyLineChanges
 * (extensions/git/src/staging.ts), including the two end-of-document
 * special cases: deletions of the final line and insertions after the
 * final line, which determine whether the new last line keeps a
 * trailing EOL.
 */
export function applyLineChangesToRawBytes(
    parentBytes: Buffer,
    modifiedBytes: Buffer,
    diffs: LineChange[]
): Buffer {
    const original = new RawLines(parentBytes);
    const modified = new RawLines(modifiedBytes);

    const result: RawLine[] = [];
    let currentLine = 0; // 0-based index into original

    for (const diff of diffs) {
        const isInsertion = diff.originalEndLineNumber === 0;
        const isDeletion = diff.modifiedEndLineNumber === 0;

        let endLine = isInsertion
            ? diff.originalStartLineNumber
            : diff.originalStartLineNumber - 1; // exclusive, 0-based

        if (isDeletion && diff.originalStartLineNumber === original.count) {
            // deleting the very last original line: the line that remains
            // last is the modified side's line at modifiedStartLineNumber.
            // Use its raw bytes verbatim (git's text-level version loses the
            // trailing EOL here; raw bytes carry the truth).
            endLine -= 1;
            result.push(...original.lines.slice(currentLine, endLine));
            const keep = modified.lineAt(diff.modifiedStartLineNumber);
            if (keep) {
                result.push(keep);
            } else if (original.lines[endLine]) {
                result.push({ text: original.lines[endLine].text, eol: null });
            }
        } else {
            result.push(...original.lines.slice(currentLine, endLine));
        }

        if (!isDeletion) {
            let fromIndex = diff.modifiedStartLineNumber - 1; // 0-based
            if (
                isInsertion &&
                diff.originalStartLineNumber === original.count
            ) {
                // Insertion after the final line. When the parent's last
                // line has no trailing EOL, the inserted lines must carry
                // the line break (it is part of the user's edit). When the
                // parent already ends with an EOL, pushing it again would
                // double it — insert directly instead. (The text-level
                // Git original cannot see this distinction; raw bytes can.)
                const previous = original.lines[diff.originalStartLineNumber - 1];
                if (!previous || !previous.eol) {
                    const mPrev = modified.lines[fromIndex - 1];
                    if (mPrev && mPrev.eol) {
                        result.push({
                            text: Buffer.alloc(0),
                            eol: mPrev.eol,
                        });
                    }
                }
            }
            result.push(
                ...modified.lines.slice(
                    fromIndex,
                    diff.modifiedEndLineNumber
                )
            );
        }

        currentLine = isInsertion
            ? diff.originalStartLineNumber
            : diff.originalEndLineNumber;
    }

    result.push(...original.lines.slice(currentLine));
    return RawLines.join(result);
}

/**
 * Trim the buffers to the same line count when the trailing EOL state
 * differs. Not needed for applyLineChangesToRawBytes (raw lines carry
 * their own terminators), provided for tests and diagnostics.
 */
export function rawLineCount(bytes: Buffer): number {
    return new RawLines(bytes).count;
}

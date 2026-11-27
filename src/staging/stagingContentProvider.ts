/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Björn Wallbäck. All rights reserved.
 *  Original Copyright (c) Ben Crowl. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
    Uri,
    workspace,
    Disposable,
    TextDocumentContentProvider,
} from "vscode";
import * as fs from "fs";

/**
 * `hgstage://` — serves staged blob content into text documents, so the
 * diff editor can show:
 *   - staged resources: parent revision (hg://) vs staged blob (hgstage://)
 *   - working resources of staged files: staged blob vs working file
 *
 * The blob's absolute path *is* the URI path: content-addressed blobs are
 * immutable, so no invalidation is needed — a re-staged file gets a new
 * blob hash and therefore a new URI.
 */
export const STAGED_SCHEME = "hgstage";

export interface StagedUriParams {
    /** repo-relative path of the staged file */
    rel: string;
    /** repository root (native path) */
    root: string;
}

export function toStagedUri(
    blobPath: string,
    params: StagedUriParams
): Uri {
    return Uri.file(blobPath).with({
        scheme: STAGED_SCHEME,
        query: encodeURIComponent(JSON.stringify(params)),
    });
}

export function fromStagedUri(uri: Uri): StagedUriParams | undefined {
    try {
        return JSON.parse(decodeURIComponent(uri.query)) as StagedUriParams;
    } catch {
        return undefined;
    }
}

export class StagingContentProvider
    implements TextDocumentContentProvider, Disposable {
    private disposables: Disposable[] = [];

    constructor() {
        this.disposables.push(
            workspace.registerTextDocumentContentProvider(
                STAGED_SCHEME,
                this
            )
        );
    }

    provideTextDocumentContent(uri: Uri): string {
        try {
            return fs.readFileSync(uri.fsPath).toString("utf8");
        } catch {
            return "";
        }
    }

    dispose(): void {
        for (const d of this.disposables) {
            d.dispose();
        }
    }
}

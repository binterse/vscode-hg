/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Björn Wallbäck. All rights reserved.
 *  Original Copyright (c) Ben Crowl. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from "fs";
import * as path from "path";
import { Uri, EventEmitter, Event } from "vscode";
import {
    StagingStore,
    StagedEntry,
    JournalRecord,
    sha1,
} from "./stagingStore";
import { applyLineChangesToRawBytes } from "./rawLines";
import { LineChange } from "../diff";

/**
 * Git-like virtual staging index for one Mercurial repository.
 *
 * The index stores, per staged file, the *content* that will be committed
 * (a blob), never "line numbers" or bare file names. Committing runs a
 * standard `hg commit` whose per-file content is redirected to the blobs
 * by the bundled hg helper extension (see hgext/vscode_hg.py); the
 * working directory is never touched by staging or committing.
 */

export interface IStagingHost {
    /** repository root (native path) */
    readonly root: string;
    /** raw bytes of a file's content at the working-directory parent */
    catAtParent(relPath: string): Promise<Buffer>;
    /** 40-hex node id of the working-directory parent */
    parentHex(): Promise<string>;
    hgAdd(relPaths: string[]): Promise<void>;
    /** `hg rm --after`: mark missing files as removed (metadata only) */
    hgRemoveAfter(relPaths: string[]): Promise<void>;
    hgForget(relPaths: string[]): Promise<void>;
    /** run the partial-commit pipeline */
    hgCommitWithStaging(
        message: string,
        helperPath: string,
        manifestPath: string,
        fileList: string[]
    ): Promise<void>;
    /** can the hg helper extension be loaded by this Mercurial? */
    probeHelper(helperPath: string): Promise<boolean>;
}

export interface StagingManifest {
    parent: string;
    files: {
        [path: string]: {
            blob?: string;
            exec?: boolean;
            link?: boolean;
            copy?: string;
            possiblyDirty?: boolean;
        };
    };
}

export function helperExtensionPath(): string {
    // <extensionRoot>/out/staging/virtualIndex.js -> <extensionRoot>/hgext
    return path.join(__dirname, "..", "..", "hgext", "vscode_hg.py");
}

const LOCK_OWNER = "vscode-hg";

export class VirtualStagingIndex {
    readonly store: StagingStore;
    private _entries = new Map<string, StagedEntry>();
    private _parentRev: string | undefined;
    /** set when a populated index no longer matches the repo parent */
    private _staleBasis = false;

    private _onDidChange = new EventEmitter<void>();
    readonly onDidChange: Event<void> = this._onDidChange.event;

    /** true once the hg helper extension has been probed and loads */
    private _helperOk: boolean | undefined;

    constructor(private host: IStagingHost) {
        this.store = new StagingStore(host.root);
    }

    get helperOk(): boolean {
        return this._helperOk === true;
    }

    async probe(): Promise<boolean> {
        this._helperOk = await this.host.probeHelper(
            helperExtensionPath()
        );
        return this._helperOk;
    }

    /** Load persisted state; call at repository activation. */
    async init(): Promise<void> {
        await this.probe();
        const state = this.store.load();
        if (state) {
            this._parentRev = state.parentRev;
            this._entries = state.entries;
            await this.recoverFromJournal();
        }
    }

    private async recoverFromJournal(): Promise<void> {
        const journal = this.store.readJournal();
        if (!journal) {
            return;
        }
        const parent = await this.host.parentHex();
        if (parent === journal.parentRev) {
            // The commit never landed (crash or failure before hg ran);
            // staging metadata is intact, nothing was lost.
            this.store.clearJournal();
            return;
        }

        // The parent moved while a commit was in flight. This is NOT
        // proof that our commit landed — an unrelated external commit
        // could have happened instead. Verify content before dropping
        // anything: every journal file's content in the new parent must
        // match the staged blob (or, for deletions, the file must be gone).
        let verified = true;
        for (const relPath of journal.files) {
            const entry = this._entries.get(relPath);
            if (!entry) {
                continue;
            }
            if (entry.status === "R") {
                try {
                    await this.host.catAtParent(relPath);
                    verified = false; // still present: deletion not committed
                } catch {
                    // gone from the new parent: deletion committed
                }
                continue;
            }
            if (!entry.blob) {
                continue;
            }
            const blob = this.store.readBlob(entry.blob);
            let committed: Buffer | undefined;
            try {
                committed = await this.host.catAtParent(relPath);
            } catch {
                committed = undefined;
            }
            if (!blob || !committed || !blob.equals(committed)) {
                verified = false;
                break;
            }
        }

        this.store.clearJournal();
        if (verified) {
            for (const relPath of journal.files) {
                this._entries.delete(relPath);
            }
            this._parentRev = parent;
            this.persist();
        } else {
            // The commit cannot be verified: keep the user's staged
            // entries, refuse to commit them, and surface the state.
            this._staleBasis = true;
        }
    }

    get size(): number {
        return this._entries.size;
    }

    entry(relPath: string): StagedEntry | undefined {
        return this._entries.get(relPath);
    }

    /** All entries, for display and diff routing. */
    entries(): Map<string, StagedEntry> {
        return this._entries;
    }

    get parentRev(): string | undefined {
        return this._parentRev;
    }

    /** true when the persisted state no longer matches the repo parent. */
    async needsAttention(): Promise<boolean> {
        return this._entries.size > 0 && this._staleBasis;
    }

    private persist(): void {
        if (this._entries.size === 0) {
            // An empty index must not keep a stale basis revision.
            this._parentRev = undefined;
            this.store.clear();
        } else if (this._parentRev) {
            this.store.save(this._parentRev, this._entries);
        }
        this._onDidChange.fire();
    }

    async setParentRev(parentHex: string): Promise<void> {
        if (this._entries.size === 0) {
            this._parentRev = parentHex;
            this._staleBasis = false;
            return;
        }
        if (this._parentRev === parentHex) {
            this._staleBasis = false;
            return;
        }
        // A populated index on a changed parent is NEVER silently
        // re-based: its blobs were built on the old parent. Keep the old
        // basis so the commit pipeline refuses; surface as needs-attention
        // until the user unstages (or the parent returns).
        this._staleBasis = true;
    }

    private async requireHelper(): Promise<void> {
        if (this._helperOk === undefined) {
            await this.probe();
        }
        if (!this._helperOk) {
            throw new Error(
                "Partial staging is unavailable: this Mercurial cannot load the bundled helper extension."
            );
        }
    }

    /**
     * Stage whole files. Untracked files get `hg add`ed (metadata only);
     * deletions of missing files get `hg rm --after`.
     */
    async stageFiles(relPaths: string[]): Promise<void> {
        await this.requireHelper();
        for (const relPath of relPaths) {
            await this.stageOne(relPath, async (parentBytes) => {
                const diskBytes = await this.readDisk(relPath);
                if (diskBytes === undefined) {
                    return { status: "R", bytes: undefined };
                }
                if (parentBytes === undefined) {
                    return { status: "A", bytes: diskBytes };
                }
                if (diskBytes.equals(parentBytes)) {
                    // no staged delta: drop any previous entry
                    return null;
                }
                return { status: "M", bytes: diskBytes };
            });
        }
    }

    /**
     * Stage selected line changes of one file.
     *
     * `basisBytes` is the left-side content of the diff the user acted on
     * (the parent revision for an unstaged file, the current staged blob
     * for a partially staged one). Verified against current state so a
     * stale diff view can never stage onto changed content.
     */
    async stageLineChanges(
        relPath: string,
        basisBytes: Buffer,
        modifiedBytes: Buffer,
        diffs: LineChange[]
    ): Promise<void> {
        await this.requireHelper();
        if (diffs.length === 0) {
            return;
        }
        if (!this._parentRev) {
            this._parentRev = await this.host.parentHex();
        }

        const existing = this._entries.get(relPath);
        let parentBytes: Buffer | undefined;
        let catError: Error | undefined;
        try {
            parentBytes = await this.host.catAtParent(relPath);
        } catch (err) {
            parentBytes = undefined; // new/untracked file, or hg failure
            catError = err as Error;
        }

        // Verify the basis is current: staging must never compose on
        // content that changed underneath the diff view.
        const expectedBasis = existing?.blob
            ? this.store.readBlob(existing.blob)
            : parentBytes;
        if (!expectedBasis || !basisBytes.equals(expectedBasis)) {
            throw new Error(
                `The staged view for "${relPath}" is out of date. ` +
                    "Close and reopen the diff, then stage again." +
                    (catError
                        ? ` (hg could not read the parent version: ${catError.message})`
                        : "")
            );
        }

        const stagedBytes = applyLineChangesToRawBytes(
            expectedBasis,
            modifiedBytes,
            diffs
        );
        if (stagedBytes.equals(expectedBasis) && !existing) {
            return; // nothing selected
        }

        const entry: StagedEntry = existing
            ? { ...existing }
            : {
                  status: parentBytes === undefined ? "A" : "M",
              };
        if (!stagedBytes.equals(expectedBasis)) {
            entry.blob = this.store.writeBlob(stagedBytes);
            const diskBytes = await this.readDisk(relPath);
            if (diskBytes) {
                entry.workingHashAtStage = sha1(diskBytes);
            }
        }

        if (entry.status === "A") {
            await this.host.hgAdd([relPath]);
        }
        this._entries.set(relPath, entry);
        this.persist();
    }

    /**
     * Unstage whole files. Unstaging an added file forgets it (metadata
     * only) so it returns to untracked.
     */
    async unstageFiles(relPaths: string[]): Promise<void> {
        for (const relPath of relPaths) {
            const entry = this._entries.get(relPath);
            if (!entry) {
                continue;
            }
            if (entry.status === "A") {
                try {
                    await this.host.hgForget([relPath]);
                } catch {
                    // file may have been dealt with externally; continue
                }
            }
            this._entries.delete(relPath);
        }
        this.persist();
    }

    async unstageAll(): Promise<void> {
        await this.unstageFiles([...this._entries.keys()]);
    }

    /**
     * Unstage selected line changes: the new staged blob keeps only
     * `keepChanges` (all staged changes minus the user's selection).
     * Removing everything unstages the file entirely.
     */
    async unstageLineChanges(
        relPath: string,
        parentBytes: Buffer,
        blobBytes: Buffer,
        keepChanges: LineChange[]
    ): Promise<void> {
        const entry = this._entries.get(relPath);
        if (!entry || !entry.blob) {
            return;
        }

        // Mirror stageLineChanges' stale-basis guard: never compose the
        // new blob from caller-supplied bytes that don't match current
        // index state.
        const currentParent = await this.host.parentHex();
        if (this._parentRev !== currentParent) {
            throw new Error(
                `The staged changes for "${relPath}" were based on an older revision. ` +
                    "Unstage the file and re-stage it."
            );
        }
        const currentBlob = this.store.readBlob(entry.blob);
        if (!currentBlob || !blobBytes.equals(currentBlob)) {
            throw new Error(
                `The staged view for "${relPath}" is out of date. ` +
                    "Close and reopen the diff, then unstage again."
            );
        }
        if (entry.status !== "A") {
            let cat: Buffer | undefined;
            try {
                cat = await this.host.catAtParent(relPath);
            } catch {
                cat = undefined;
            }
            if (!cat || !cat.equals(parentBytes)) {
                throw new Error(
                    `The staged view for "${relPath}" is out of date. ` +
                        "Close and reopen the diff, then unstage again."
                );
            }
        }

        const newBytes = applyLineChangesToRawBytes(
            parentBytes,
            blobBytes,
            keepChanges
        );
        if (newBytes.equals(parentBytes)) {
            // everything unstaged
            if (entry.status === "A") {
                await this.unstageFiles([relPath]);
                return;
            }
            this._entries.delete(relPath);
            this.persist();
            return;
        }
        entry.blob = this.store.writeBlob(newBytes);
        this._entries.set(relPath, entry);
        this.persist();
    }

    /** Read the staged blob for a file, if staged. */
    readStaged(relPath: string): Buffer | undefined {
        const entry = this._entries.get(relPath);
        if (!entry || !entry.blob) {
            return undefined;
        }
        return this.store.readBlob(entry.blob);
    }

    /**
     * Commit exactly the staged content. Returns true when this index
     * handled the commit; false when the caller should fall back.
     */
    async commitStaged(message: string): Promise<boolean> {
        if (this._entries.size === 0) {
            return false;
        }
        await this.requireHelper();

        if (!(await this.reconcileOrRefuse())) {
            return false;
        }

        if (!this.store.acquireLock(LOCK_OWNER)) {
            throw new Error(
                "Another VS Code instance is operating on this repository's staging state; retry shortly."
            );
        }

        const journal: JournalRecord = {
            op: "commit",
            startedAt: Date.now(),
            parentRev: this._parentRev!,
            files: [...this._entries.keys()],
        };
        this.store.writeJournal(journal);

        try {
            const manifest = await this.buildManifest();
            const manifestPath = path.join(this.store.root, "manifest.json");
            this.store.writeManifestFile(manifestPath, manifest);

            const parentBefore = await this.host.parentHex();
            await this.host.hgCommitWithStaging(
                message,
                helperExtensionPath(),
                manifestPath,
                [...this._entries.keys()]
            );

            const parentAfter = await this.host.parentHex();
            if (parentBefore === parentAfter) {
                // commit failed without throwing? treat as failure
                throw new Error(
                    "Commit did not produce a new revision; staging kept."
                );
            }
            // Success: exactly the staged content is committed; remaining
            // working-dir differences now show as unstaged changes.
            this._entries.clear();
            this._parentRev = parentAfter;
            this.persist();
            this.store.clearJournal();
            return true;
        } finally {
            this.store.releaseLock();
        }
    }

    private async reconcileOrRefuse(): Promise<boolean> {
        const parent = await this.host.parentHex();
        if (this._parentRev === parent) {
            return true;
        }
        throw new Error(
            `The working directory parent has changed (index was built on ${this._parentRev?.slice(
                0,
                12
            )}, current is ${parent.slice(0, 12)}). ` +
                "Unstage and re-stage your changes before committing."
        );
    }

    private async buildManifest(): Promise<StagingManifest> {
        const files: StagingManifest["files"] = {};
        for (const [relPath, entry] of this._entries) {
            if (entry.status === "R") {
                files[relPath] = { possiblyDirty: false };
                continue;
            }
            if (!entry.blob) {
                continue;
            }
            const blobPath = this.store.blobPath(entry.blob);
            const blobBytes = this.store.readBlob(entry.blob);
            const diskBytes = await this.readDisk(relPath);
            const possiblyDirty =
                !diskBytes || !blobBytes || !diskBytes.equals(blobBytes);
            files[relPath] = {
                blob: blobPath,
                exec: entry.execFlag,
                copy: entry.copySource,
                possiblyDirty,
            };
        }
        return { parent: this._parentRev!, files };
    }

    /**
     * Shared staging core: run a per-file decision under the parent-rev
     * bookkeeping, then persist.
     */
    private async stageOne(
        relPath: string,
        decide: (
            parentBytes: Buffer | undefined
        ) => Promise<
            { status: "M" | "A" | "R"; bytes?: Buffer } | null
        >,
        opts: { isUntracked?: boolean; isMissing?: boolean } = {}
    ): Promise<void> {
        if (!this._parentRev) {
            this._parentRev = await this.host.parentHex();
        }

        let parentBytes: Buffer | undefined;
        if (!opts.isUntracked) {
            try {
                parentBytes = await this.host.catAtParent(relPath);
            } catch {
                parentBytes = undefined; // new file (or cat failed)
            }
        }

        const decision = await decide(parentBytes);
        if (!decision) {
            this._entries.delete(relPath);
            this.persist();
            return;
        }

        const entry: StagedEntry = {
            status: decision.status,
            workingHashAtStage: undefined,
        };

        if (decision.status === "R") {
            // Deletion staging requires the file to be missing; record it
            // in the dirstate so `hg commit <file>` includes the removal.
            await this.host.hgRemoveAfter([relPath]);
        } else if (decision.bytes) {
            entry.blob = this.store.writeBlob(decision.bytes);
            const diskBytes = await this.readDisk(relPath);
            if (diskBytes) {
                entry.workingHashAtStage = sha1(diskBytes);
            }
        }

        if (decision.status === "A") {
            // Make the membership visible to plain hg (metadata only).
            await this.host.hgAdd([relPath]);
        }

        const previous = this._entries.get(relPath);
        this._entries.set(relPath, { ...previous, ...entry });
        this.persist();
    }

    /** Stage an untracked file's content. */
    async stageUntracked(relPath: string, diskBytes: Buffer): Promise<void> {
        await this.requireHelper();
        await this.stageOne(
            relPath,
            async () => ({ status: "A", bytes: diskBytes }),
            { isUntracked: true }
        );
    }

    /** Stage the deletion of a file that is missing on disk. */
    async stageDeletion(relPath: string): Promise<void> {
        await this.requireHelper();
        const diskBytes = await this.readDisk(relPath);
        if (diskBytes !== undefined) {
            throw new Error(
                `"${relPath}" still exists on disk; staging its deletion ` +
                    "(git's rm --cached) is not supported by Mercurial's dirstate."
            );
        }
        await this.stageOne(
            relPath,
            async () => ({ status: "R" }),
            { isMissing: true }
        );
    }

    /** Read a working-directory file's bytes, or undefined if missing. */
    async readDisk(relPath: string): Promise<Buffer | undefined> {
        const abs = path.join(this.host.root, ...relPath.split("/"));
        return await new Promise((resolve) => {
            fs.readFile(abs, (err, data) =>
                resolve(err ? undefined : data)
            );
        });
    }

    dispose(): void {
        this._onDidChange.dispose();
    }
}

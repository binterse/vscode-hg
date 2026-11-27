/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Björn Wallbäck. All rights reserved.
 *  Original Copyright (c) Ben Crowl. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

/**
 * Persistent, content-addressed staging store for one repository,
 * rooted at `<repo>/.hg/vscode-hg/` (unversioned: invisible to hg,
 * survives VS Code restarts, travels with the repository).
 *
 * Layout:
 *   blobs/<sha1>            staged content snapshots (raw bytes)
 *   index.json              staging state (atomic write via temp + rename)
 *   index.json.tmp          staging state in flight
 *   journal.json            intent record for crash recovery
 *   lock                    concurrency guard (two VS Code instances)
 *   lock.stale              lock takeover marker
 *
 * Invariants:
 * - blobs are write-once: content is addressed by its own sha1, so a
 *   blob present on disk is always the content recorded in the index.
 * - index.json is only ever replaced by atomic rename; readers see
 *   either the old or the new state, never a partial write.
 * - the journal is written before any multi-step mutation starts and
 *   removed after it verifiably finished; a journal found at startup
 *   means "recover or flag", never "guess".
 */

export type StagedFileStatus = "M" | "A" | "R";

export interface StagedEntry {
    /** staged status relative to the index's parent revision */
    status: StagedFileStatus;
    /** sha1 of the staged content blob (not set for status "R") */
    blob?: string;
    /** rename source, repo-relative, when the staged change is a rename */
    copySource?: string;
    /** staged executable flag */
    execFlag?: boolean;
    /** sha1 of the working-file bytes at stage time (external-change aid) */
    workingHashAtStage?: string;
}

export interface StagingStateFile {
    version: 1;
    /** 40-hex node id the staged content is based on */
    parentRev: string;
    entries: { [path: string]: StagedEntry };
}

export interface StagingState {
    parentRev: string;
    entries: Map<string, StagedEntry>;
}

export interface JournalRecord {
    op: "commit";
    startedAt: number;
    parentRev: string;
    files: string[];
}

const LOCK_STALE_MS = 30_000;

function entriesToObject(
    entries: Map<string, StagedEntry>
): { [path: string]: StagedEntry } {
    const out: { [path: string]: StagedEntry } = {};
    for (const [key, value] of entries) {
        out[key] = value;
    }
    return out;
}

export class StagingStore {
    readonly root: string;
    readonly blobsDir: string;
    readonly indexPath: string;
    readonly journalPath: string;
    readonly lockPath: string;

    private _state: StagingState | undefined;

    constructor(repoRoot: string) {
        this.root = path.join(repoRoot, ".hg", "vscode-hg");
        this.blobsDir = path.join(this.root, "blobs");
        this.indexPath = path.join(this.root, "index.json");
        this.journalPath = path.join(this.root, "journal.json");
        this.lockPath = path.join(this.root, "lock");
        this.ensureDirs();
    }

    private ensureDirs(): void {
        for (const dir of [this.root, this.blobsDir]) {
            try {
                fs.mkdirSync(dir, { recursive: true });
            } catch (err) {
                // EEXIST on races is fine; anything else surfaces on first use.
                if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
                    throw err;
                }
            }
        }
    }

    get exists(): boolean {
        return fs.existsSync(this.indexPath);
    }

    load(): StagingState | undefined {
        this._state = undefined;
        if (!fs.existsSync(this.indexPath)) {
            return undefined;
        }
        try {
            const raw = JSON.parse(
                fs.readFileSync(this.indexPath, "utf8")
            ) as StagingStateFile;
            if (raw.version !== 1) {
                // Unknown future format: do not guess — treat as needs-attention.
                return undefined;
            }
            this._state = {
                parentRev: raw.parentRev,
                entries: new Map(Object.entries(raw.entries || {})),
            };
            return this._state;
        } catch {
            // Corrupt index: surface as empty; callers reconcile via journal.
            return undefined;
        }
    }

    get state(): StagingState | undefined {
        return this._state;
    }

    save(parentRev: string, entries: Map<string, StagedEntry>): void {
        const file: StagingStateFile = {
            version: 1,
            parentRev,
            entries: entriesToObject(entries),
        };
        const tmp = this.indexPath + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(file, null, 1), {
            encoding: "utf8",
        });
        fs.renameSync(tmp, this.indexPath);
        this._state = { parentRev, entries };
    }

    clear(): void {
        try {
            fs.unlinkSync(this.indexPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
            }
        }
        this._state = undefined;
        // Blobs are content-addressed and write-once: leaving them behind is
        // safe (they are invisible and tiny); cleanup is opportunistic.
        this.gcBlobs();
    }

    private gcBlobs(): void {
        try {
            const keep = new Set<string>();
            for (const entry of this._state?.entries.values() || []) {
                if (entry.blob) {
                    keep.add(entry.blob);
                }
            }
            for (const name of fs.readdirSync(this.blobsDir)) {
                if (!keep.has(name)) {
                    try {
                        fs.unlinkSync(path.join(this.blobsDir, name));
                    } catch {
                        // best-effort only
                    }
                }
            }
        } catch {
            // best-effort only
        }
    }

    writeBlob(bytes: Buffer): string {
        const hash = crypto.createHash("sha1").update(bytes).digest("hex");
        const blobPath = this.blobPath(hash);
        if (!fs.existsSync(blobPath)) {
            const tmp = blobPath + ".tmp";
            fs.writeFileSync(tmp, bytes);
            fs.renameSync(tmp, blobPath);
        }
        return hash;
    }

    blobPath(hash: string): string {
        return path.join(this.blobsDir, hash);
    }

    readBlob(hash: string): Buffer | undefined {
        try {
            return fs.readFileSync(this.blobPath(hash));
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                return undefined;
            }
            throw err;
        }
    }

    readJournal(): JournalRecord | undefined {
        try {
            return JSON.parse(
                fs.readFileSync(this.journalPath, "utf8")
            ) as JournalRecord;
        } catch {
            return undefined;
        }
    }

    writeJournal(record: JournalRecord): void {
        this.atomicWrite(this.journalPath, JSON.stringify(record, null, 1));
    }

    clearJournal(): void {
        try {
            fs.unlinkSync(this.journalPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
            }
        }
    }

    /** Atomically write the commit manifest (helper input). */
    writeManifestFile(file: string, manifest: unknown): void {
        this.atomicWrite(file, JSON.stringify(manifest));
    }

    private atomicWrite(file: string, contents: string): void {
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, contents, { encoding: "utf8" });
        fs.renameSync(tmp, file);
    }

    /**
     * Cross-instance guard. Held only for the duration of in-process
     * synchronous mutation sequences; a lock older than LOCK_STALE_MS is
     * considered abandoned (crashed holder) and taken over.
     */
    acquireLock(owner: string): boolean {
        this.ensureDirs();
        try {
            fs.writeFileSync(
                this.lockPath,
                JSON.stringify({ owner, at: Date.now() }),
                { flag: "wx" }
            );
            return true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
                throw err;
            }
            const age = this.lockAge();
            if (age !== undefined && age > LOCK_STALE_MS) {
                try {
                    fs.unlinkSync(this.lockPath);
                } catch {
                    return false;
                }
                return this.acquireLock(owner);
            }
            return false;
        }
    }

    releaseLock(): void {
        try {
            fs.unlinkSync(this.lockPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
            }
        }
    }

    private lockAge(): number | undefined {
        try {
            const raw = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
            return Date.now() - raw.at;
        } catch {
            return undefined;
        }
    }
}

export function sha1(bytes: Buffer): string {
    return crypto.createHash("sha1").update(bytes).digest("hex");
}

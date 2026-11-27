/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Björn Wallbäck. All rights reserved.
 *  Original Copyright (c) Ben Crowl. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import "mocha";
import * as assert from "assert";
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as tmp from "tmp";
import {
    VirtualStagingIndex,
    IStagingHost,
    helperExtensionPath,
} from "../../staging/virtualIndex";
import { RawLines } from "../../staging/rawLines";
import { DiffComputer } from "vscode-diff";

/**
 * Real-repository tests for the virtual staging index and the
 * partial-commit pipeline (hg helper extension included).
 *
 * Success is measured by *content*: the committed changeset's content
 * and the remaining working-directory content are asserted
 * independently, never by exit codes alone.
 */

class TestHost implements IStagingHost {
    readonly root: string;

    constructor(root: string) {
        this.root = root;
    }

    hg(args: string[]): { stdout: Buffer; status: number; stderr: string } {
        const r = cp.spawnSync("hg", args, { cwd: this.root, maxBuffer: 64 * 1024 * 1024 });
        return {
            stdout: r.stdout || Buffer.alloc(0),
            status: r.status === null ? -1 : r.status,
            stderr: (r.stderr || "").toString(),
        };
    }

    async catAtParent(relPath: string): Promise<Buffer> {
        const r = this.hg(["cat", relPath, "-r", "."]);
        assert.strictEqual(r.status, 0, `hg cat ${relPath}: ${r.stderr}`);
        return r.stdout;
    }

    async parentHex(): Promise<string> {
        const r = this.hg(["log", "-r", ".", "-T", "{node}"]);
        assert.strictEqual(r.status, 0, `hg log: ${r.stderr}`);
        return r.stdout.toString().trim();
    }

    async hgAdd(relPaths: string[]): Promise<void> {
        this.hg(["add", ...relPaths]);
    }

    async hgRemoveAfter(relPaths: string[]): Promise<void> {
        this.hg(["remove", "--after", ...relPaths]);
    }

    async hgForget(relPaths: string[]): Promise<void> {
        this.hg(["forget", ...relPaths]);
    }

    async hgCommitWithStaging(
        message: string,
        helperPath: string,
        manifestPath: string,
        fileList: string[]
    ): Promise<void> {
        const r = this.hg([
            "commit",
            "--config",
            `extensions.vscode_hg=${helperPath}`,
            "--vscode-staging-manifest",
            manifestPath,
            "-m",
            message,
            "--",
            ...fileList,
        ]);
        if (r.status !== 0) {
            throw new Error(`hg commit failed: ${r.stderr}`);
        }
    }

    async probeHelper(helperPath: string): Promise<boolean> {
        const r = this.hg([
            "--config",
            `extensions.vscode_hg=${helperPath}`,
            "--version",
        ]);
        return r.status === 0;
    }
}

function diffOf(parentBytes: Buffer, modifiedBytes: Buffer): any[] {
    const p = new RawLines(parentBytes).lines.map((l) => l.text.toString());
    const m = new RawLines(modifiedBytes)
        .lines.map((l) => l.text.toString());
    const computer = new DiffComputer(p, m, {
        shouldPostProcessCharChanges: false,
        shouldIgnoreTrimWhitespace: true,
        shouldMakePrettyDiff: false,
        shouldComputeCharChanges: false,
        maxComputationTime: 0,
    });
    return computer.computeDiff().changes;
}

suite("staging (real repository)", function () {
    this.enableTimeouts(false);
    tmp.setGracefulCleanup();

    let cwd: string;
    let host: TestHost;
    let index: VirtualStagingIndex;

    const B = (s: string) => Buffer.from(s, "utf8");

    function writeFile(rel: string, contents: string): void {
        const abs = path.join(cwd, ...rel.split("/"));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, contents);
    }

    function readFile(rel: string): string {
        return fs.readFileSync(path.join(cwd, ...rel.split("/")), "utf8");
    }

    function catAt(rel: string, rev = "."): string {
        const r = host.hg(["cat", rel, "-r", rev]);
        assert.strictEqual(r.status, 0, `hg cat ${rel}@${rev}: ${r.stderr}`);
        return r.stdout.toString();
    }

    function commitBase(message: string): void {
        const r = host.hg(["commit", "-m", message, "--addremove"]);
        assert.strictEqual(r.status, 0, `hg commit: ${r.stderr}`);
    }

    async function commitStagedExpectOk(message: string): Promise<void> {
        const handled = await index.commitStaged(message);
        assert.ok(handled, "commitStaged should handle a populated index");
    }

    suiteSetup(async function () {
        cwd = fs.realpathSync.native(tmp.dirSync().name);
        host = new TestHost(cwd);
        host.hg(["init"]);

        writeFile("alpha.txt", "alpha line A\nalpha line B\n");
        writeFile("beta.txt", "beta one\nbeta two\n");
        commitBase("base");

        index = new VirtualStagingIndex(host);
        await index.init();
        assert.ok(index.helperOk, "hg helper extension must load in test env");
    });

    test("stage one hunk of two; commit exactly the staged hunk", async function () {
        // two independent modified regions
        const parent = B("alpha line A\nalpha line B\n");
        const modified = B("alpha line A STAGED\nalpha line B\nalpha line C\n");
        writeFile("alpha.txt", modified.toString());

        const changes = diffOf(parent, modified);
        assert.strictEqual(changes.length, 2, "expected two hunks");

        // stage only the first hunk
        await index.stageLineChanges("alpha.txt", parent, modified, [
            changes[0],
        ]);
        assert.strictEqual(index.size, 1);
        const entry = index.entry("alpha.txt")!;
        assert.strictEqual(entry.status, "M");

        await commitStagedExpectOk("partial: first hunk only");

        // committed content: exactly the staged hunk
        assert.strictEqual(
            catAt("alpha.txt"),
            "alpha line A STAGED\nalpha line B\n"
        );
        // working directory: untouched, still has the second change
        assert.strictEqual(
            readFile("alpha.txt"),
            "alpha line A STAGED\nalpha line B\nalpha line C\n"
        );
        // remainder is visible to plain hg
        assert.ok(host.hg(["status", "alpha.txt"]).stdout.includes("M"));
    });

    test("staged blob matches disk when whole file staged; no working row", async function () {
        writeFile("alpha.txt", "reset content\n");
        // discard via hg so alpha is clean at parent
        host.hg(["revert", "--no-backup", "alpha.txt"]);
        const parent = B("alpha line A STAGED\nalpha line B\n");
        const modified = B("alpha line A STAGED\nalpha line B CHANGED\n");
        writeFile("alpha.txt", modified.toString());

        await index.stageFiles(["alpha.txt"]);
        const entry = index.entry("alpha.txt")!;
        const blob = index.store.readBlob(entry.blob!)!;
        assert.ok(blob.equals(modified), "whole-file stage keeps exact bytes");

        await index.unstageFiles(["alpha.txt"]);
        assert.strictEqual(index.size, 0);
    });

    test("stage hunks from multiple files; commit together", async function () {
        const alphaParent = B("alpha line A STAGED\nalpha line B\n");
        const alphaMod = B("alpha line A STAGED\nalpha line B STAGED TOO\n");
        writeFile("alpha.txt", alphaMod.toString());

        const betaParent = B("beta one\nbeta two\n");
        const betaMod = B("beta one\nbeta two\nbeta three\n");
        writeFile("beta.txt", betaMod.toString());

        await index.stageLineChanges(
            "alpha.txt",
            alphaParent,
            alphaMod,
            diffOf(alphaParent, alphaMod)
        );
        await index.stageLineChanges(
            "beta.txt",
            betaParent,
            betaMod,
            diffOf(betaParent, betaMod)
        );
        assert.strictEqual(index.size, 2);

        await commitStagedExpectOk("two files, partial");

        assert.strictEqual(
            readFile("alpha.txt"),
            "alpha line A STAGED\nalpha line B STAGED TOO\n"
        );
        assert.strictEqual(
            readFile("beta.txt"),
            "beta one\nbeta two\nbeta three\n"
        );
    });

    test("unstage individual changes", async function () {
        const parent = B("beta one\nbeta two\nbeta three\n");
        const modified = B("beta one X\nbeta two\nbeta three Y\n");
        writeFile("beta.txt", modified.toString());

        const changes = diffOf(parent, modified);
        assert.strictEqual(changes.length, 2);

        // stage both, then unstage the second
        await index.stageLineChanges("beta.txt", parent, modified, changes);
        const staged = index.store.readBlob(
            index.entry("beta.txt")!.blob!
        )!;

        await index.unstageLineChanges("beta.txt", parent, staged, [
            changes[0],
        ]);

        await commitStagedExpectOk("unstaged second change");
        assert.strictEqual(
            catAt("beta.txt"),
            "beta one X\nbeta two\nbeta three\n"
        );
        assert.strictEqual(
            readFile("beta.txt"),
            "beta one X\nbeta two\nbeta three Y\n"
        );
    });

    test("editing after partial staging keeps staged content exact", async function () {
        const parent = B("beta one X\nbeta two\nbeta three\n");
        const firstEdit = B("beta one X\nbeta two\nbeta three FIRST\n");
        writeFile("beta.txt", firstEdit.toString());
        await index.stageLineChanges(
            "beta.txt",
            parent,
            firstEdit,
            diffOf(parent, firstEdit)
        );

        // further edit on disk after staging
        const secondEdit = B("beta one X\nbeta two\nbeta three FIRST SECOND\n");
        writeFile("beta.txt", secondEdit.toString());

        await commitStagedExpectOk("staged before further edit");
        assert.strictEqual(
            catAt("beta.txt"),
            "beta one X\nbeta two\nbeta three FIRST\n",
            "commit must contain the staged snapshot, not the later edit"
        );
        assert.strictEqual(
            readFile("beta.txt"),
            "beta one X\nbeta two\nbeta three FIRST SECOND\n",
            "later edit must remain in the working directory"
        );
    });

    test("staging state persists across a simulated restart", async function () {
        const parent = B("beta one X\nbeta two\nbeta three FIRST\n");
        const modified = B("beta one X\nbeta two\nbeta three FIRST PERSIST\n");
        writeFile("beta.txt", modified.toString());
        await index.stageLineChanges(
            "beta.txt",
            parent,
            modified,
            diffOf(parent, modified)
        );
        assert.strictEqual(index.size, 1);

        // simulate restart: brand-new index over the same store
        const revived = new VirtualStagingIndex(host);
        await revived.init();
        assert.strictEqual(revived.size, 1, "entries survive restart");
        const revivedEntry = revived.entry("beta.txt")!;
        assert.ok(revivedEntry.blob);

        const handled = await revived.commitStaged("committed after restart");
        assert.ok(handled);
        assert.strictEqual(
            catAt("beta.txt"),
            "beta one X\nbeta two\nbeta three FIRST PERSIST\n"
        );
        assert.strictEqual(revived.size, 0);

        // the revived instance owns the state now; resync the suite handle
        index = new VirtualStagingIndex(host);
        await index.init();
    });

    test("interrupted commit (crash after journal, before hg) recovers cleanly", async function () {
        const parent = B("beta one X\nbeta two\nbeta three FIRST PERSIST\n");
        const modified = B("JOURNAL\nbeta two\nbeta three FIRST PERSIST\n");
        writeFile("beta.txt", modified.toString());
        await index.stageLineChanges(
            "beta.txt",
            parent,
            modified,
            diffOf(parent, modified)
        );

        // simulate a crash mid-commit: journal written, hg never ran,
        // a stale lock is left behind
        index.store.writeJournal({
            op: "commit",
            startedAt: Date.now(),
            parentRev: (await host.parentHex()),
            files: ["beta.txt"],
        });
        // a stale lock: old enough for the takeover threshold
        fs.writeFileSync(
            index.store.lockPath,
            JSON.stringify({
                owner: "crashed-instance",
                at: Date.now() - 120_000,
            })
        );

        const revived = new VirtualStagingIndex(host);
        await revived.init();
        assert.strictEqual(revived.size, 1, "entry intact after crash");
        assert.strictEqual(
            revived.store.readJournal(),
            undefined,
            "journal cleared: parent unchanged means commit never landed"
        );
        // stale lock taken over: commit proceeds
        const handled = await revived.commitStaged("recovered after crash");
        assert.ok(handled);
        assert.strictEqual(
            catAt("beta.txt"),
            "JOURNAL\nbeta two\nbeta three FIRST PERSIST\n"
        );

        // the revived instance owns the state now; resync the suite handle
        index = new VirtualStagingIndex(host);
        await index.init();
    });

    test("failed commit hook: index intact, nothing committed, retry succeeds", async function () {
        const parent = B("JOURNAL\nbeta two\nbeta three FIRST PERSIST\n");
        const modified = B("HOOKTEST\nbeta two\nbeta three FIRST PERSIST\n");
        writeFile("beta.txt", modified.toString());
        await index.stageLineChanges(
            "beta.txt",
            parent,
            modified,
            diffOf(parent, modified)
        );

        // reject every commit with a hook
        fs.writeFileSync(
            path.join(cwd, ".hg", "hgrc"),
            "[hooks]\npretxncommit.reject = false\n"
        );

        let failed = false;
        try {
            await index.commitStaged("must fail");
        } catch {
            failed = true;
        }
        assert.ok(failed, "hook rejection must surface as an error");
        assert.strictEqual(index.size, 1, "index intact after hook failure");
        assert.strictEqual(
            catAt("beta.txt"),
            "JOURNAL\nbeta two\nbeta three FIRST PERSIST\n",
            "repo unchanged after hook rejection"
        );
        assert.strictEqual(
            readFile("beta.txt"),
            "HOOKTEST\nbeta two\nbeta three FIRST PERSIST\n",
            "working dir untouched after hook rejection"
        );

        // remove the hook, retry
        fs.unlinkSync(path.join(cwd, ".hg", "hgrc"));
        await commitStagedExpectOk("retry after hook failure");
        assert.strictEqual(
            catAt("beta.txt"),
            "HOOKTEST\nbeta two\nbeta three FIRST PERSIST\n"
        );
        assert.strictEqual(index.size, 0);
    });

    test("commit refused when the working-directory parent changed", async function () {
        const parent = B("HOOKTEST\nbeta two\nbeta three FIRST PERSIST\n");
        const modified = B("STALE\nbeta two\nbeta three FIRST PERSIST\n");
        writeFile("beta.txt", modified.toString());
        await index.stageLineChanges(
            "beta.txt",
            parent,
            modified,
            diffOf(parent, modified)
        );

        // someone commits externally
        writeFile("external.txt", "made externally\n");
        host.hg(["add", "external.txt"]);
        const r = host.hg(["commit", "-m", "external work", "--", "external.txt"]);
        assert.strictEqual(r.status, 0, r.stderr.toString());

        // a status refresh runs (repository.applyStagingOverlay path):
        // the populated index must NOT silently re-base onto the new parent
        await index.setParentRev(await host.parentHex());
        assert.ok(
            await index.needsAttention(),
            "populated index on a changed parent must be flagged"
        );

        let refused = false;
        try {
            await index.commitStaged("should refuse");
        } catch (err) {
            refused = /parent has changed/.test((err as Error).message);
        }
        assert.ok(refused, "stale basis must be refused, never guessed");

        // unstaging through the stale index must also be refused
        let unstageRefused = false;
        try {
            await index.unstageLineChanges(
                "beta.txt",
                parent,
                index.store.readBlob(index.entry("beta.txt")!.blob!)!,
                []
            );
        } catch (err) {
            unstageRefused = /older revision/.test((err as Error).message);
        }
        assert.ok(
            unstageRefused,
            "unstaging on a stale basis must be refused, never composed"
        );

        // clean up: unstage via the whole-file path
        await index.unstageFiles(["beta.txt"]);
        assert.strictEqual(index.size, 0);
        // after full unstage the basis is fresh again
        await index.setParentRev(await host.parentHex());
        assert.strictEqual(
            await index.needsAttention(),
            false,
            "empty index must not stay flagged"
        );
    });

    test("journal + unrelated external commit: entries kept and flagged, never guessed", async function () {
        // beta.txt still carries an unstaged modification from the previous
        // test; its committed (parent) content is "HOOKTEST...".
        const parent = B("HOOKTEST\nbeta two\nbeta three FIRST PERSIST\n");
        const modified = B("AMBIGUOUS\nbeta two\nbeta three FIRST PERSIST\n");
        writeFile("beta.txt", modified.toString());
        await index.stageLineChanges(
            "beta.txt",
            parent,
            modified,
            diffOf(parent, modified)
        );

        // crash mid-commit (journal written, hg never ran)...
        index.store.writeJournal({
            op: "commit",
            startedAt: Date.now(),
            parentRev: (await host.parentHex()),
            files: ["beta.txt"],
        });
        // ...but before the restart, an UNRELATED external commit lands
        writeFile("unrelated.txt", "unrelated work\n");
        host.hg(["add", "unrelated.txt"]);
        const r = host.hg(["commit", "-m", "unexternal", "--", "unrelated.txt"]);
        assert.strictEqual(r.status, 0, r.stderr.toString());

        const revived = new VirtualStagingIndex(host);
        await revived.init();
        assert.strictEqual(
            revived.size,
            1,
            "staged entry must be kept when the landing commit cannot be verified"
        );
        assert.ok(
            await revived.needsAttention(),
            "unverifiable journal outcome must surface, not silently adopt"
        );

        let refused = false;
        try {
            await revived.commitStaged("should refuse");
        } catch (err) {
            refused = /parent has changed/.test((err as Error).message);
        }
        assert.ok(refused);
        assert.strictEqual(
            readFile("beta.txt"),
            "AMBIGUOUS\nbeta two\nbeta three FIRST PERSIST\n",
            "working dir untouched"
        );
        await revived.unstageFiles(["beta.txt"]);
        fs.unlinkSync(path.join(cwd, "unrelated.txt"));

        // the revived instance owns the state now; resync the suite handle
        index = new VirtualStagingIndex(host);
        await index.init();
    });

    test("deletion staging (missing file) commits the removal", async function () {
        fs.unlinkSync(path.join(cwd, "beta.txt"));
        await index.stageDeletion("beta.txt");
        const entry = index.entry("beta.txt")!;
        assert.strictEqual(entry.status, "R");

        await commitStagedExpectOk("remove beta");
        const r = host.hg(["cat", "beta.txt", "-r", "."]);
        assert.notStrictEqual(r.status, 0, "beta.txt must be gone");
        // parent revision still has it
        const prev = host.hg([
            "cat",
            "beta.txt",
            "-r",
            ".^",
        ]);
        assert.strictEqual(prev.status, 0);
    });

    test("staging the deletion of an existing file is refused (rm --cached unsupported)", async function () {
        writeFile("gamma.txt", "still here\n");
        let refused = false;
        try {
            await index.stageDeletion("gamma.txt");
        } catch (err) {
            refused = /still exists/.test((err as Error).message);
        }
        assert.ok(refused);
        assert.strictEqual(index.entry("gamma.txt"), undefined);
    });

    test("untracked file: stage, commit, becomes tracked", async function () {
        writeFile("new-file.txt", "brand new content\n");
        const bytes = B(readFile("new-file.txt"));
        await index.stageUntracked("new-file.txt", bytes);
        assert.strictEqual(index.entry("new-file.txt")!.status, "A");

        await commitStagedExpectOk("add new-file");
        assert.strictEqual(catAt("new-file.txt"), "brand new content\n");
    });

    test("untracked file: unstage returns it to untracked", async function () {
        writeFile("second-new.txt", "temp\n");
        const bytes = B(readFile("second-new.txt"));
        await index.stageUntracked("second-new.txt", bytes);
        await index.unstageFiles(["second-new.txt"]);
        assert.strictEqual(index.entry("second-new.txt"), undefined);
        assert.ok(
            host.hg(["status", "second-new.txt"]).stdout.includes("?"),
            "plain hg sees it untracked again"
        );
        fs.unlinkSync(path.join(cwd, "second-new.txt"));
    });

    test("CRLF line endings preserved through a partial commit", async function () {
        writeFile("crlf.txt", "one\r\ntwo\r\nthree\r\n");
        commitBase("crlf base");

        const parent = B("one\r\ntwo\r\nthree\r\n");
        const modified = B("one\r\nTWO-STAGED\r\nthree\r\nfour\r\n");
        writeFile("crlf.txt", modified.toString());

        const changes = diffOf(parent, modified);
        // stage only the modification hunk
        await index.stageLineChanges(
            "crlf.txt",
            parent,
            modified,
            changes.slice(0, 1)
        );
        await commitStagedExpectOk("crlf partial");

        assert.strictEqual(
            catAt("crlf.txt"),
            "one\r\nTWO-STAGED\r\nthree\r\n",
            "CRLF must survive into the committed content"
        );
        assert.strictEqual(
            readFile("crlf.txt"),
            "one\r\nTWO-STAGED\r\nthree\r\nfour\r\n",
            "working dir keeps the unstaged insertion"
        );
    });

    test("unicode path and content survive staging and commit", async function () {
        // NOTE: characters outside the system ANSI code page (like U+2666)
        // are unsupported in *filenames* by Mercurial itself on Windows;
        // cp1252-encodable names are the supported universe there.
        writeFile("üñï/data räum.txt", " Räum ✓\n");
        commitBase("unicode base");

        const rel = "üñï/data räum.txt";
        const parent = B(" Räum ✓\n");
        const modified = B(" Räum ✓ STAGED\n");
        writeFile(rel, modified.toString());

        await index.stageLineChanges(
            rel,
            parent,
            modified,
            diffOf(parent, modified)
        );
        await commitStagedExpectOk("unicode partial");
        assert.strictEqual(catAt(rel), " Räum ✓ STAGED\n");
    });
});

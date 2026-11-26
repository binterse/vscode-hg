# Virtual staging index — module spec

Depends on `architecture.md` (`vscode-hg-architecture`). Owns everything between "the user staged something" and "the commit contains exactly that".

## Boundary

`src/staging/` owns: the persistent index (`<repo>/.hg/vscode-hg/`), staged-content materialization, stage/unstage of files/hunks/line-ranges, the commit pipeline, journaling/recovery, and the SCM group semantics for staged vs working resources. It does **not** own: the SCM view rendering (existing `resourceGroups.ts`), diff display (existing diff machinery, fed by this module's contents), or remote/sync actions.

## Interface (as consumed by the rest of the extension)

- `stage(uris) / stageAll()` — whole files.
- `stageChange(uri, lineChanges)` / `stageSelectedLineChanges(uri, diff, selections)` — hunks and selected ranges, materialized via the existing `applyLineChanges` port.
- `unstage(uris) / unstageAll()`.
- `revertChange(uri, lineChanges)` — with confirmation, reverts from the *staged* view.
- `stagedResources / workingResources` — two group views with Git semantics: staged = parent→blob, working = blob→disk. A file with both appears in both.
- `commit(message, opts)` — the partial-commit pipeline.
- Events: index changed, journal state changed (needs-attention).

## Model & invariants

- Index entry per file: `{ status, blob, renameSource?, execFlag?, workingHashAtStage, parentRev }`. Blob store is content-addressed, dedup'd; `index.json` updated by write-temp+rename only.
- `stage` materializes the staged content blob from parent content + selection (never "remembers line numbers" — content, always).
- Staging an untracked file → real `hg add`; staging deletion of a missing file → `hg rm --after`; both are metadata-only and reversible; both verified by post-op `hg status`.
- Working files are never written by this module. The only working-dir-visible effects are dirstate metadata ops above.
- External-change detection: any disk content ≠ `workingHashAtStage` simply shows as an unstaged change (Git semantics); the commit still commits the exact staged blob.
- Commit pipeline: lock → journal(write intent) → verify (parent rev, blobs intact) → `hg commit --config extensions.vscode_hg=<helper> -- <files>` with per-file manifest → helper returns → `set_possibly_dirty` for partially-committed files (inside helper) → verify commit content (manifest hashes vs resulting changeset) → journal(clear) → unlock. Any step's failure: leave journal, surface recovery path; never mark a step done that wasn't.
- Helper contract (`hgext/vscode_hg.py`): given `--vscode-staging-manifest <json>`, wraps `workingfilectx.data/flags/renamed` for listed files for one commit; refuses to load if hg version lacks required APIs (probe reports capability at activation).
- Parent-rev change (update/merge/external): reconcile on activation/refresh — recompute blob basis if cleanly re-appliable, else mark index needs-attention and show it in the SCM view; never silent.

## Verification hooks (drives the test suite)

Every commit test asserts *both* sides independently: committed changeset content (via `hg cat -r .`) and remaining working-dir content (via disk reads), not exit codes. Restart/crash/concurrency/eol/binary/Unicode-path cases are first-class tests, per the goal doc.

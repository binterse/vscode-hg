# Architecture — enhanced vscode-hg

Parent: `goal-and-requirements.md` (`vscode-hg-git-parity`). This is the durable record of how the fork is structured and why. Implementation specifics live in module specs; this file holds the boundaries and decisions.

## Baseline

Upstream `mrcrowl/vscode-hg` v1.9.1 is a port-in-spirit of VS Code's built-in Git extension: `model.ts` finds/open repositories, `repository.ts` wraps a repo with groups + commands, `hg.ts` shells out to the `hg` CLI, `resourceGroups.ts` builds the SCM view, `commands.ts` registers commands/menus. Its "staging" is UI-only bookkeeping (in-memory file lists; commit = `hg commit <files>`, i.e. whole-file content; state lost on restart). We keep this skeleton and replace the staging model.

## Components

- **Virtual staging index** (new; the heart of the project) — a persistent, content-addressed, per-repository index stored under `<repo>/.hg/vscode-hg/` (unversioned, restart-safe, invisible to `hg status`). Owns `staging` state and the commit pipeline. See module spec `staging-index.md`.
- **HG-side helper extension** (new) — a small MIT Python extension (`hgext/vscode_hg.py`, shipped inside the VSIX) that, for the duration of one commit, wraps `mercurial.context.workingfilectx` `data()/flags()/renamed()` so the commit reads staged content from our store instead of the working copy, and marks partially-committed files with `dirstate.set_possibly_dirty` (falling back to `normallookup` on older hg). Technique pioneered by TortoiseHg's GPL `partialcommit.py` — reimplemented from scratch, no code copied, credited in docs.
- **Repository actions** (existing `autoinout.ts`, `statusbar.ts` — hardened) — pull/push/update/sync with duplicate-click protection and incoming/outgoing counts.
- **Rename detection** (new module) — background candidate detection + one-click `hg rename --after` recording; renders through the existing `Resource` rename model.
- **Shelve/tags** (existing commands, upgraded to Git-parity UX via Quick Picks/toolbar).

## The staging decision (and what was rejected)

Mercurial has no index. Investigated options, all measured against the brief's rules (no working-dir mutation during commit where avoidable; no interactive-prompt automation; no unsupported internals):

1. **Chosen — commit-content wrapping via the HG helper extension.** `hg commit` runs unchanged (hooks, branch, author, subrepos all standard) with an explicit staged file list; the helper redirects per-file content to our staged blobs, then restores dirstate consistency with `set_possibly_dirty`. Working copy untouched at commit time — TortoiseHg switched to this model after the older working-directory dance caused Windows file-permission problems. Dirstate-level *membership* is handled with ordinary metadata ops at stage time: staging an untracked file performs a real `hg add` (visible to other hg clients — documented behavior), staging a deletion of a *missing* file performs `hg rm --after`.
2. Rejected: working-dir swap dance (revert→apply→commit→restore) — touches files, crash windows, Windows locks; sanctioned by the brief only as last resort, and a strictly better option exists.
3. Rejected: `hg import --bypass` (commits a patch without touching the working dir — real and useful) + dirstate reparent — Mercurial has *no supported way* to move the dirstate parent afterwards; `debugsetparents` is explicitly discouraged by hg core (stale dirstate → wrong "clean" reports). Documented here because it will look tempting again.
4. Rejected: automating `hg commit -i` / `record` prompts — the brief forbids fragile prompt automation.
5. Rejected: upstream's in-memory file lists — commits whole files, loses state on restart; unsafe.

## Safety model (applies to every mutation)

- **Index layout** (all under `.hg/vscode-hg/`): `blobs/` (content-addressed snapshots), `index.json` (per-file staged state: path → status, blob, rename source, recorded working hash; plus parent rev), `journal` (intent record before any multi-step mutation), `lock` (O_EXCL; two VS Code instances coordinate), staging temp files written via temp+atomic-rename.
- **Before critical ops** verify: dirstate parent == index parent rev; no unexpected external changes to files we rely on (content hashes). Mismatch → abort + reconcile-or-flag, never guess.
- **Crash recovery**: on activation, a stale `journal` triggers verification-driven recovery (finish or roll back metadata-only steps; blobs and working files are never victims — the only working-dir-touching ops are `hg add`/`hg rm --after`, both metadata-only and reversible).
- **Command construction**: every hg invocation goes through the existing arg-array spawn (no shell string building); paths with spaces/Unicode tested.
- **Never** automatic: purge, strip, force push, forced clean update, overwrite of externally-changed files.

## Cross-cutting rules

- Expensive work is async + debounced (existing `decorators.ts` throttle/debounce stays).
- The helper extension is loaded per-invocation via `--config extensions.vscode_hg=<path>`; load capability is probed at activation and partial staging degrades gracefully (disabled with a message) if the installed hg can't load it.
- UI parity: native SCM menus/diff-editor actions/Codicons only; staged resources diff parent→blob, working resources diff blob→disk — no custom webviews.
- Compatibility floor: helper uses only stable wrapfunction APIs + `set_possibly_dirty`/`normallookup`; features degrade on unsupported hg versions.

## Known, deliberate limitations

- Staging the deletion of a file that *still exists on disk* (git's `rm --cached`) has no safe dirstate representation → unsupported, with a clear message.
- If the repo's parent revision changes while an index is populated, the index is reconciled against the new parent when safe, otherwise flagged "needs attention" — never silently re-based.
- **Windows filenames beyond the system ANSI code page** (e.g. CJK characters on a Western locale, emoji): unsupported by Mercurial *itself* (its Windows file access uses ANSI Win32 APIs) — verified experimentally on hg 7.2.4; `hg add` fails or silently skips such files regardless of this extension. cp1252-encodable names (ä ö ü ñ …) work fully. On Linux/macOS hg stores UTF-8 natively and all names are supported.

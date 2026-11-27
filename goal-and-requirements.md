# Enhanced Mercurial integration for VS Code (vscode-hg)

**A Mercurial extension for VS Code that makes switching between Git and Mercurial repositories feel seamless — mirroring the built-in Git extension's UX on top of safe, transparent Mercurial operations.**

## Overview

We extend the existing open-source extension [`mrcrowl/vscode-hg`](https://github.com/mrcrowl/vscode-hg) (fork under the owner's GitHub account, named `vscode-hg`, upstream history and license preserved) rather than writing a new extension from scratch. Microsoft's built-in Git extension ([`extensions/git`](https://github.com/microsoft/vscode/tree/main/extensions/git)) is the primary reference for functionality, UX, icons, menus, commands and workflows. Mercurial-specific implementation details are handled transparently in the background — the user never needs an interactive Mercurial terminal session.

## Problem

Developers who work in both Git and Mercurial repositories in VS Code get a first-class experience in Git (staged/unstaged groups, hunk-level staging from the diff editor, stash, one-click sync) and a visibly second-class one in Mercurial: the current extension lacks partial staging entirely (Mercurial has no staging index), has no Git-like diff-editor staging actions, weak rename detection, and no shelf/stash or tag management in the Source Control UI. Day-to-day source control in Mercurial repos feels foreign, requires terminal workarounds, and invites mistakes — particularly around committing more than intended.

## Target Users

- **Daily Mercurial users in VS Code** — the owner included — including large enterprise repositories; they want their normal workflow to "just work" like Git's.
- **Mixed-environment developers** — people switching between Git and Mercurial repositories who should not have to relearn the Source Control view.

## Jobs to Be Done

- When I have modified a file and only want to commit part of it, I want to stage a hunk or selected lines from the diff editor, so I can commit exactly what I intend and keep the rest in the working directory.
- When I rename files outside of Mercurial, I want the rename detected and **recorded before I commit**, so the commit's diff stays readable — Mercurial, unlike Git, does not detect renames at commit time, and without a recorded rename the commit shows a huge delete-plus-add diff instead of a small, reviewable one.
- When I want to set my work aside temporarily, I want to shelve and unshelve from the toolbar, so I can switch contexts without learning Mercurial's CLI.
- When I sync with a remote, I want Pull / Push / Refresh / Update as one-click toolbar actions, so repository sync feels the same as Git's.
- When I mark a revision, I want to create, move and delete tags from the Source Control UI — and, when I choose, tag the revision I'm committing **in the same commit** — so tags don't each need to take up their own changeset, while working changes never sneak into a tag-only commit.

## Key User Story

Open a modified file from **Changes**, select a hunk in the diff editor, click the staging action; repeat across files; review **Staged Changes**; type a commit message and click **Commit** — only the staged modifications are committed, and all remaining modifications stay in the working directory. A file with both staged and unstaged edits appears in both groups, exactly as with Git.

## Goals

- Stage or unstage a file, a hunk, or a selected line range in at most two clicks from the diff editor.
- Commit only staged content, verified by tests that independently check committed content and remaining working-directory content.
- Survive a crash or external interruption at any point with zero data loss (durable journal + recovery).
- Keep the Source Control toolbar to compact, one-click-safe actions consistent with VS Code's visual language.
- Pass the automated test suite (real temporary Mercurial repositories; disposable local remotes) on Windows and Linux.
- Produce an installable, clearly-labeled development VSIX without touching the user's real repositories.

## Non-Goals

- Building a new extension from scratch instead of extending the existing fork.
- Publishing to the VS Code Marketplace without the owner's explicit approval.
- Custom webviews or separate interfaces where native VS Code functionality provides an equivalent experience.
- Relying on internal/proposed VS Code APIs or on fragile automation of interactive Mercurial prompts.
- Automatically performing unsafe operations: force push, purge, strip, forced clean update, unexpected update/merge/rebase.
- Blindly automating interactive terminal sessions or depending on output parsing of them.
- Publishing or modifying the user's actual work repositories or production remotes during development.

## Success Conditions

- The unmodified upstream extension builds, installs and passes its own tests before any changes are introduced.
- Every capability below is covered by automated tests using real temporary repositories; a test counts as successful only if resulting content is verified, not merely because a command exited zero.
- Interrupted operations (crash mid-commit, failed hooks, external file changes, two VS Code instances on one repo) recover or report with clear instructions — never silent loss.
- UI comparison against the built-in Git extension (screenshots, workflow walkthrough in an Extension Development Host) shows parity within documented, justified limits.
- Deliverables exist: working fork, source, tests, GitHub Actions CI, VSIX, README, user docs, architecture docs, recovery/safety docs, Git-vs-Hg screenshot comparison, verified-features and known-limitations lists.

## Capabilities

Each capability is justified against a Goal or Success Condition above.

1. **Git-parity Source Control UX.** Panel layout with Staged Changes / Changes groups; diff editor actions; inline and gutter buttons; toolbar icons; context menus; commit workflow; progress indicators; shortcuts; tooltips and terminology; error handling and confirmations — reusing native VS Code APIs, UI components and Codicons wherever possible. *Justified by: parity goal, toolbar goal.*
2. **Partial staging and partial commits** (highest priority). Stage/unstage entire files, individual hunks, and selected line ranges; multiple files; inspect staged and unstaged changes independently; revert selected ranges with safety mechanisms. Backed by a **virtual staging index** that stores actual selected content or patches (never bare file names / line numbers), surviving VS Code restarts, detecting external changes, and reconciling or flagging itself when the repository revision changes. Never silently commit additional content. *Justified by: staging goal, key user story, data-integrity principle.*
3. **Repository actions.** Pull, Push, Refresh, Update — each one click on the toolbar — plus an optional safe Git-like Sync. Incoming/outgoing counts where possible, background progress, duplicate-click protection. Refresh and Update clearly distinguishable; investigate a safe Pull+Update action. Respect per-repository remotes, auth and Mercurial settings. *Justified by: toolbar goal, sync JTBD.*
4. **Rename detection.** Background detection of renames/moves done outside Mercurial (with/without content changes, across directories, whole directories, simultaneous renames, case-only renames on Windows) using `hg rename --after`, `hg addremove --similarity`, `hg status --copies` and file similarity; **recording happens before commit** so commit diffs stay readable (a recorded rename shows a small content diff, not a huge delete-plus-add pair); one-click confirmation; display as a rename (Git-like) with diff relative to the original file; optional auto-record of high-confidence matches (off by default); minimal Quick Pick for ambiguous matches; consistent interaction with the virtual index. *Justified by: rename JTBD, data-integrity principle.*
5. **Shelve and Unshelve.** Toolbar icons for both, backed by Mercurial's native shelving. Shelve all/selected files/staged/unstaged (hunks if the backend permits); automatic meaningful shelf names, no mandatory naming dialog; opt-in untracked files. Unshelve via Quick Pick (name, date, description, affected files) with Apply / Pop (prefer retain-until-verified) / inspect / delete-with-confirmation; conflict continue/abort; never discard existing working changes; disabled-with-explanation when partial staging makes an operation unsafe. *Justified by: shelve JTBD, data-integrity principle.*
6. **Tag management.** View, create (current or selected revision), move, remove, search and navigate tags via native Quick Picks and context menus; local vs global tags handled correctly (global tags modify `.hgtags` and add a changeset — never accidentally including other working changes); **tagging the commit being made is supported and often desirable, so a tag doesn't need its own changeset**; explicit confirmation for moves/deletes; no auto-push of tag changesets; safe while the working directory has staged or unstaged changes. *Justified by: tag JTBD.*
7. **Data integrity and recovery.** Durable operation journals and recovery mechanisms for critical operations; state verification before/after; concurrency protection for two VS Code instances on one repository; safe argument construction (spaces, Unicode, special characters); no credentials in logs or recovery files; clear recovery instructions when automated recovery is impossible. Covers crashes, failing commands/hooks, external file changes, unsaved buffers, merge/unresolved states, partially staged files renamed or deleted, binary files, mixed encodings and line endings, network/auth failures, half-completed shelve/unshelve, and extension failure after a successful Mercurial operation. *Justified by: no-data-loss goal, success conditions.*

## Non-Functional Requirements

- **Platforms:** Windows, Linux, macOS where practical, WSL, VS Code Remote Development; multiple repositories in one workspace; a range of supported Mercurial versions.
- **Performance:** efficient from small repos to enterprise monorepos — asynchronous expensive work, debounced filesystem events, incremental status updates and caching, no extension-host freezes during diffs/rename detection/hg commands, graceful degradation on unsupported Mercurial features.
- **Development identity:** the development build must be distinguishable from the official published extension.
- **No unnecessary runtime dependencies or external services.**

## Durable Principles

Priority order, when trade-offs collide: **1. no data loss → 2. correct Mercurial behavior → 3. Git-like user experience → 4. minimal clicks → 5. performance → 6. maintainability.** Never silently lose, overwrite, or commit unintended user changes. Investigate existing implementations before writing new functionality. Never claim a feature works unless it has been tested. Features are kept modular and incremental, suitable for eventual upstream pull requests; changes are committed with meaningful messages. Where exact visual parity is impossible within stable VS Code APIs, implement the closest safe native alternative and document the difference.

## Technology

| Aspect | Choice | Rationale |
|---|---|---|
| Base | Fork of `mrcrowl/vscode-hg` (GitHub, upstream remote kept, license preserved) | The brief mandates extending the existing extension, not building from scratch |
| UI | Public, stable VS Code extension APIs; native UI components, menus, Codicons; diff editor integrations | Git-parity UX without webviews; avoids internal-API breakage |
| VCS operations | `hg` CLI executed transparently in the background, safely-constructed arguments | No interactive terminal sessions; no fragile prompt automation |
| Staging | Virtual staging index storing actual content/patches (design TBD in `architecture.md`; patch-based preferred to minimize working-directory mutation) | Mercurial has no native staging index |
| Shelving | Mercurial's native `shelve` support | Git-stash-like behavior without new storage machinery |
| Testing | Real disposable temporary Mercurial repositories; disposable local remotes; Extension Development Host for UI | Tests must verify content, not just exit codes |
| Distribution | Dev-labeled VSIX; no Marketplace publication without explicit approval | Owner's decision preserved |

## Alternatives Considered

Investigated at initialization (Jan 2026):

- **`mrcrowl/vscode-hg` v1.9.1** (chosen base; MIT, © Ben Crowl). In-memory "staging" only — it moves whole files between UI groups and commits them with `hg commit <file list>`, committing the file's entire working content; state lost on restart; no hunk/line staging. Has shelve/unshelve commands via the hg shelve extension, `revertChange`, and a single integration test.
- **`basheerrjoub/merc`** (fork, 2 commits ahead): performance and bug fixes, republished as marketplace `hsdev38/vscode-hg 1.10.0` and `vivekvijayan/hg 2.0.5` — no staging work.
- **`incidentist/vscode-hg`** (fork): shelve/issue branches, already merged upstream via PR #200.
- **Marketplace `jake-coltman/Hg` 0.0.4** — basic support only. **`yvesdb/mercurial-lens`**, **`fama/mercurial-graph`** — orthogonal (history lens / graph view).
- **No existing fork or extension implements content-level partial staging for Mercurial** — the highest-priority capability is original work on this fork.

Upstream open issues that overlap our scope: #191 (shelve support), #211 (revert selected range), #212 (auto-pull bug), #187 (incoming/outgoing parallelism) — good upstream-PR candidates.

# vscode_hg.py - helper extension for the VS Code "Hg" extension
#
# Enables Git-like partial commits: `hg commit` reads the content of staged
# files from a staging manifest (content-addressed blobs) instead of the
# working copy, leaving the working directory completely untouched.
#
# The technique of wrapping workingfilectx.data/flags/renamed around a
# commit was pioneered by TortoiseHg's partialcommit.py (GPLv2, Steve
# Borho); this is an independent MIT implementation written from scratch
# against the documented Mercurial extension APIs - no TortoiseHg code is
# included. See CREDITS in the repository.
#
# Copyright (c) 2026 Björn Wallbäck
# MIT licensed (see LICENSE.txt in the repository root).
#
# Compatibility: Python 3, Mercurial >= 5.2. Loads are probed by the VS Code
# extension; on failure, partial staging degrades gracefully.

"""Partial-commit support for the VS Code Hg extension.

Usage (driven by the extension, not by humans):

    hg commit --config extensions.vscode_hg=<path> \
        --vscode-staging-manifest <manifest.json> -m <msg> -- <files...>

The manifest is JSON (UTF-8):

    {
        "parent":  "<40-hex node id the commit must sit on>",
        "files": {
            "repo/relative/path": {
                "blob":          "/abs/path/to/staged-content-file",
                "exec":          false,
                "link":          false,
                "copy":          "original/path" | null,
                "possiblyDirty": true
            }
        }
    }

Safety:
- If the manifest's parent does not match the current working-directory
  parent, the commit aborts before touching anything.
- If the extension cannot be loaded, or the manifest is absent, `hg commit`
  behaves exactly as stock Mercurial.
- After a successful commit, partially staged files (whose committed blob
  differs from disk) are marked set_possibly_dirty so the dirstate stays
  consistent.
"""

import json
import os

from mercurial import (
    commands,
    context,
    error,
    extensions,
    node,
    pycompat,
)

testedwith = b"5.2 5.4 5.6 5.7 5.8 5.9 6.1 6.2 6.3 6.4 6.5 6.6 6.7 6.8 6.9 7.0 7.1 7.2"


def _load_manifest(ui, manifest_path):
    try:
        with open(manifest_path, "rb") as f:
            manifest = json.loads(f.read().decode("utf-8"))
    except (OSError, ValueError) as e:
        raise error.Abort(b"vscode-hg: cannot read staging manifest: %s"
                          % pycompat.bytestr(e))
    files = {}
    for relpath, entry in manifest.get("files", {}).items():
        if not entry.get("blob"):
            continue
        files[os.fsencode(relpath)] = {
            b"blob": os.fsencode(entry["blob"]),
            b"exec": bool(entry.get("exec", False)),
            b"link": bool(entry.get("link", False)),
            b"copy": (os.fsencode(entry["copy"])
                      if entry.get("copy") else None),
            b"possibly_dirty": bool(entry.get("possiblyDirty", False)),
        }
    return manifest.get("parent"), files


def _filtered_like_wread(repo, path, raw):
    """Return raw bytes filtered exactly as repo.wread(path) would filter
    on-disk content. Uses the repo's own encode filter patterns; falls back
    to raw bytes if the internal filter plumbing is unavailable."""
    try:
        return repo._filter(repo._encodefilterpats, path, raw)
    except AttributeError:
        return raw


def vscode_partial_commit(orig, ui, repo, *pats, **opts):
    manifest_path = opts.pop("vscode_staging_manifest", None)
    if manifest_path:
        expected_parent, files = _load_manifest(ui, manifest_path)
        if not files:
            # Empty manifest: stock commit, nothing to substitute.
            return orig(ui, repo, *pats, **opts)

        parent_hex = repo[b"."].hex()
        if isinstance(parent_hex, bytes):
            parent_hex = parent_hex.decode("ascii")
        if expected_parent and parent_hex != expected_parent:
            raise error.Abort(
                b"vscode-hg: staging manifest was built for revision %s "
                b"but the working directory parent is %s; refusing to "
                b"commit (re-stage your changes)"
                % (pycompat.bytestr(expected_parent), parent_hex)
            )

        # Sanity: every blob must exist and be readable before the commit
        # starts, so a missing blob cannot leave a half-committed state.
        for relpath, entry in files.items():
            blob = entry[b"blob"]
            if not os.path.isfile(blob):
                raise error.Abort(
                    b"vscode-hg: staged content for %s is missing (%s); "
                    b"refusing to commit" % (relpath, blob)
            )

        repo._vscode_files = files
        try:
            ret = orig(ui, repo, *pats, **opts)
        finally:
            possibly_dirty = [
                relpath for relpath, entry in files.items()
                if entry[b"possibly_dirty"]
            ]
            del repo._vscode_files
            if possibly_dirty:
                _mark_possibly_dirty(repo, possibly_dirty)
        return ret
    return orig(ui, repo, *pats, **opts)


def _mark_possibly_dirty(repo, files):
    """Record that these files' on-disk state must be re-examined by the
    next status call, so partially committed files correctly show their
    unstaged remainder."""
    with repo.wlock():
        ds = repo.dirstate
        try:
            # Mercurial >= 6.4 requires an explicit dirstate guard.
            with ds.changing_files(repo):
                for f in files:
                    ds.set_possibly_dirty(f)
        except AttributeError:
            for f in files:
                ds.set_possibly_dirty(f)


def _entry(self):
    files = getattr(self._repo, "_vscode_files", None)
    if files is None:
        return None
    return files.get(self._path)


def wfctx_data(orig, self):
    entry = _entry(self)
    if entry is not None:
        with open(entry[b"blob"], "rb") as f:
            raw = f.read()
        return _filtered_like_wread(self._repo, self._path, raw)
    return orig(self)


def wfctx_flags(orig, self):
    entry = _entry(self)
    if entry is not None:
        return (b"x" if entry[b"exec"] else b"") + \
               (b"l" if entry[b"link"] else b"")
    return orig(self)


def wfctx_renamed(orig, self):
    entry = _entry(self)
    if entry is not None:
        if entry[b"copy"]:
            return entry[b"copy"], node.nullid
        return None
    return orig(self)


def uisetup(ui):
    extensions.wrapfunction(context.workingfilectx, b"data", wfctx_data)
    extensions.wrapfunction(context.workingfilectx, b"flags", wfctx_flags)
    extensions.wrapfunction(context.workingfilectx, b"renamed",
                             wfctx_renamed)
    entry = extensions.wrapcommand(commands.table, b"commit",
                                   vscode_partial_commit)
    entry[1].append(
        (b"", b"vscode-staging-manifest", b"",
         b"staging manifest JSON (internal use: VS Code Hg extension)")
    )

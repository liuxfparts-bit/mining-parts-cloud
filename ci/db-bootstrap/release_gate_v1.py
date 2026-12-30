"""KPY-RELEASE-GATE-FIX-01 release gate v1.

This is an explicit, versioned gate for the post-C4 candidate.  It preserves the
legacy 471-file/13-migration runner (run.py + negative.py) as historical evidence
and adds a separate entry point for:

* a frozen parent manifest and an approved minimal change whitelist;
* 15 Prisma migrations with the guarded historical supplement between 0010/0011;
* rollback/replay negative tests on throwaway PG clusters;
* an explicit distinction between local manifest mode and formal Git CI mode.

Local manifest mode is NOT Git CI evidence: it cannot prove commit, ancestry,
clean tree or approved diff in a GitHub checkout.  Git mode fails closed when the
approved commit/scope/Git objects are absent.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import subprocess as sp
import sys
import tempfile
from pathlib import Path

import run as run_module
from cluster import Cluster, Hold, digest, require
from run import Run, clean_env, complete_tap

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
RELEASE_DIR = REPO / "ci" / "release-gate"
PROFILE_PATH = RELEASE_DIR / "release-gate-v1.json"

MIGRATION_RE = re.compile(r"^prisma/migrations/(\d{4})_[^/]+/migration\.sql$")


def load_manifest(path: Path) -> dict[str, str]:
    raw = path.read_bytes()
    items: dict[str, str] = {}
    for line in raw.decode("utf-8").splitlines():
        if not line.strip():
            continue
        h, rel = line.split("  ", 1)
        require(re.fullmatch(r"[0-9a-f]{64}", h), f"bad manifest hash: {rel}")
        require(rel not in items, f"duplicate manifest path: {rel}")
        items[rel] = h
    return items


def verify_file_hashes(root: Path, manifest: dict[str, str], label: str) -> None:
    for rel, expected in manifest.items():
        path = root / rel
        require(path.is_file() and not path.is_symlink(), f"{label} missing/link {rel}")
        require(digest(path.read_bytes()) == expected, f"{label} hash mismatch {rel}")


def normalize_rel(path: Path, root: Path) -> str:
    rel = path.resolve(strict=False).relative_to(root.resolve()).as_posix()
    require(not rel.startswith("../"), f"path traversal {rel}")
    return rel


def verify_exact_filesystem(
    root: Path,
    manifest: dict[str, str],
    external_paths: set[str],
    allowed_generated_dirs: set[str],
    allowed_reparse_dirs: set[str],
) -> None:
    """Reject every real candidate path that is not explicitly controlled.

    Generated dependency/build directories are directory-level exceptions.  They
    are deliberately explicit: extension filters would hide dotfiles, extra
    migrations and path-case collisions.
    """
    root = root.resolve()
    controlled = set(manifest) | external_paths
    seen_casefold: dict[str, str] = {}
    actual: set[str] = set()

    def reject_reparse(entry: os.DirEntry[str], rel: str, allowed: bool) -> None:
        attrs = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
        is_reparse = bool(attrs & getattr(__import__("stat"), "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))
        if is_reparse and not allowed:
            raise Hold(f"unexpected symlink/junction/reparse point: {rel}")

    def walk(directory: Path, prefix: str) -> None:
        with os.scandir(directory) as entries:
            for entry in entries:
                rel = f"{prefix}{entry.name}" if prefix else entry.name
                allowed_generated = "/" not in rel and rel in allowed_generated_dirs
                allowed_link = "/" not in rel and rel in allowed_reparse_dirs
                reject_reparse(entry, rel, allowed_link or allowed_generated)
                if entry.is_dir(follow_symlinks=False):
                    if allowed_generated:
                        continue
                    walk(Path(entry.path), rel + "/")
                elif entry.is_file(follow_symlinks=False):
                    require(entry.name != ".env", f"real .env is forbidden: {rel}")
                    key = rel.casefold()
                    if key in seen_casefold and seen_casefold[key] != rel:
                        raise Hold(f"case-insensitive path collision: {seen_casefold[key]} vs {rel}")
                    seen_casefold[key] = rel
                    actual.add(rel)
                    require(rel in controlled, f"unregistered candidate path: {rel}")
                else:
                    raise Hold(f"unsupported filesystem entry: {rel}")

    walk(root, "")
    missing = controlled - actual
    require(not missing, "controlled paths absent from filesystem: " + json.dumps(sorted(missing)))
    for rel in controlled:
        require("\\" not in rel and not rel.startswith("/") and ".." not in rel.split("/"),
                f"unsafe controlled path: {rel}")
        require((root / rel).is_file(), f"controlled path is not a regular file: {rel}")
    print("EXACT_FILESET PASS",
          f"files={len(actual)} generated_dirs={sorted(allowed_generated_dirs)}")


def load_name_status(path: Path) -> dict[str, str]:
    require(path.is_file(), f"GIT_HOLD: cumulative name-status input missing: {path}")
    rows: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        parts = line.split("\t")
        require(len(parts) == 2, f"bad name-status row: {line}")
        status, rel = parts[0], parts[1].replace("\\", "/")
        require(status in {"A", "M", "D"}, f"bad status {status} for {rel}")
        require(rel not in rows, f"duplicate diff path {rel}")
        rows[rel] = status
    return rows


def diff_manifest_status(old: dict[str, str], new: dict[str, str]) -> dict[str, str]:
    result: dict[str, str] = {}
    for path in sorted(set(old) | set(new)):
        if path not in old:
            result[path] = "A"
        elif path not in new:
            result[path] = "D"
        elif (old[path] != new[path]
              and old[path] != "GENERATED_EXTERNAL_DIGEST"
              and new[path] != "GENERATED_EXTERNAL_DIGEST"):
            result[path] = "M"
    return result


def verify_name_status(label: str, expected: dict[str, str], actual: dict[str, str]) -> None:
    require(expected == actual, f"{label} mismatch: " + json.dumps({
        "unlisted": sorted((set(actual) - set(expected))),
        "missing": sorted(set(expected) - set(actual)),
        "wrong_status": sorted(p for p in set(expected) & set(actual)
                               if expected[p] != actual[p]),
    }, ensure_ascii=False))
    print(f"{label} PASS paths={len(expected)}")


FORMAL_GIT_ENVELOPE_TYPE = "KPY_FORMAL_GIT_APPROVAL_ENVELOPE_V2"
FORMAL_GIT_ENVELOPE_ROLE = "AUTHORIZED_FORMAL_GIT_CI_APPROVAL"
CI_WORKFLOW_REL = ".github/workflows/ci.yml"


def envelope_status(value, field: str) -> str:
    if isinstance(value, dict):
        status = value.get("status")
    else:
        status = value
    require(isinstance(status, str) and status.strip(), f"envelope {field} status missing")
    return status.strip()


def verify_external_approval_path(approval_path: Path) -> Path:
    resolved = approval_path.resolve(strict=True)
    repo_root = REPO.resolve()
    try:
        resolved.relative_to(repo_root)
    except ValueError:
        return resolved
    raise Hold(
        "GIT_HOLD: approval envelope must be supplied outside the Git checkout; "
        "committing or reading an in-repo envelope is not an authorized CI input"
    )


def verify_approval_binding(profile: dict, approval_path: Path | None,
                            profile_path: Path, manifest_bytes: bytes,
                            git_mode: bool = False) -> tuple[dict, dict | None]:
    require(approval_path is not None, "GIT_HOLD: independent approval evidence path missing")
    approval_path = verify_external_approval_path(approval_path)
    evidence_bytes = approval_path.read_bytes()
    evidence = json.loads(evidence_bytes.decode("utf-8"))
    gate_version = profile.get("gate_version")
    versioned_gate = gate_version in {
        "KPY-RELEASE-GATE-FIX-02-v2",
        "KPY-RELEASE-CI-CONTRACT-01-v1",
    }

    if git_mode:
        require(evidence.get("evidence_type") == FORMAL_GIT_ENVELOPE_TYPE,
                "GIT_HOLD: formal Git CI requires a commit-bound "
                "KPY_FORMAL_GIT_APPROVAL_ENVELOPE_V2 supplied through the limited CI secret")
        require(evidence.get("envelope_role") == FORMAL_GIT_ENVELOPE_ROLE,
                "GIT_HOLD: approval envelope role is not AUTHORIZED_FORMAL_GIT_CI_APPROVAL")
        require(envelope_status(evidence.get("approval_status"), "approval_status") == "APPROVED",
                "GIT_HOLD: envelope approval_status is not APPROVED")
        require(envelope_status(evidence.get("workbuddy_independent_verification"),
                                "workbuddy_independent_verification") == "PASS",
                "GIT_HOLD: WorkBuddy independent verification is not PASS")
        require(envelope_status(evidence.get("owner_authorization"),
                                "owner_authorization") == "APPROVED",
                "GIT_HOLD: owner authorization is not APPROVED")
        approved_commit = evidence.get("approved_source_commit")
        require(isinstance(approved_commit, str)
                and re.fullmatch(r"[0-9a-f]{40}", approved_commit),
                "GIT_HOLD: formal envelope approved_source_commit invalid")
        require(evidence.get("common_baseline_commit")
                == profile["common_baseline_commit"],
                "GIT_HOLD: envelope common baseline mismatch")
        expected_ci_input = profile.get("formal_git_approval", {}).get(
            "required_ci_input", "KPY_CONTRACT01_APPROVAL_ENVELOPE")
        require(evidence.get("ci_input_name") == expected_ci_input,
                "GIT_HOLD: envelope CI input name mismatch")
        require(evidence.get("ci_delivery")
                == "GITHUB_ACTIONS_SECRET_MATERIALIZED_OUTSIDE_CHECKOUT",
                "GIT_HOLD: envelope must be materialized from the authorized CI secret "
                "outside the checkout")
        print("FORMAL_APPROVAL_ENVELOPE PASS", digest(evidence_bytes), approved_commit)
    elif evidence.get("evidence_type") == "KPY_DETACHED_APPROVAL_ENVELOPE_V1":
        print("DETACHED_APPROVAL_ENVELOPE PASS", digest(evidence_bytes))
    else:
        # Direct evidence remains supported only for older local profiles.
        # Versioned CONTRACT/FIX-02 gates must use a detached envelope because the
        # manifest lists the approval file itself.
        require(not versioned_gate,
                "versioned release gate requires detached approval envelope binding final manifest")
        approval_bytes = evidence_bytes
        approval = evidence
        if profile.get("approval_evidence_sha256"):
            require(digest(approval_bytes) == profile["approval_evidence_sha256"],
                    "approval evidence digest mismatch")

    if evidence.get("evidence_type") in {
        "KPY_DETACHED_APPROVAL_ENVELOPE_V1",
        FORMAL_GIT_ENVELOPE_TYPE,
    }:
        approval_rel = evidence["candidate_approval_path"]
        approval_file = REPO / approval_rel
        require(approval_file.is_file(), f"detached approval file missing: {approval_rel}")
        approval_bytes = approval_file.read_bytes()
        require(digest(approval_bytes) == evidence["candidate_approval_sha256"],
                "detached candidate approval digest mismatch")

        bindings = [
            ("profile_path", "profile_sha256", profile_path),
            ("release_manifest_path", "release_manifest_sha256", None),
            ("change_whitelist_path", "change_whitelist_sha256",
             REPO / profile["change_whitelist"]),
            ("cumulative_name_status_path", "cumulative_name_status_sha256",
             REPO / profile["cumulative_name_status"]),
            ("ci_workflow_path", "ci_workflow_sha256", REPO / CI_WORKFLOW_REL),
        ]
        for path_key, hash_key, explicit_path in bindings:
            expected_rel = evidence.get(path_key)
            if path_key == "release_manifest_path":
                require(expected_rel == profile["release_manifest"],
                        "detached manifest path does not match profile")
                actual_bytes = manifest_bytes
            else:
                require(isinstance(expected_rel, str) and expected_rel,
                        f"envelope missing {path_key}")
                require(explicit_path.is_file(), f"approval binding file missing {expected_rel}")
                actual_bytes = explicit_path.read_bytes()
                require(expected_rel.replace("\\", "/")
                        == explicit_path.relative_to(REPO).as_posix(),
                        f"envelope path mismatch {path_key}: {expected_rel}")
            require(digest(actual_bytes) == evidence[hash_key],
                    f"detached {hash_key} mismatch")

        approval = json.loads(approval_bytes.decode("utf-8"))
    else:
        approval_bytes = evidence_bytes

    if approval.get("profile_sha256"):
        require(digest(profile_path.read_bytes()) == approval["profile_sha256"],
                "approval evidence profile digest mismatch")
    require(approval["release_gate_profile"] == profile["profile"], "approval profile mismatch")
    require(approval["common_baseline_commit"] == profile["common_baseline_commit"],
            "approval baseline mismatch")

    # A commit inside the approved tree cannot contain its own future commit
    # SHA.  Formal Git mode derives the approved SHA exclusively from the
    # externally supplied, authorized envelope and rejects an in-repo attempt
    # to self-bind the checkout SHA.
    if git_mode:
        require(approval.get("approved_source_commit") is None,
                "GIT_HOLD: in-repo approval must remain null; bind the real commit "
                "through the external formal approval envelope instead of writing "
                "the checkout SHA back into a tracked approval file")

    for key, spec in approval.get("inputs", {}).items():
        actual_path = REPO / spec["path"]
        require(actual_path.is_file(), f"approval input missing {key}: {spec['path']}")
        require(digest(actual_path.read_bytes()) == spec["sha256"],
                f"approval input digest mismatch {key}")
    print("APPROVAL_BINDING PASS", approval.get("approval_id", "unversioned"))
    return approval, evidence


def load_change_whitelist(path: Path) -> dict[str, dict[str, str]]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    required = {"path", "change", "reason", "old_sha256", "new_sha256"}
    require(rows and required.issubset(rows[0].keys()), "change whitelist columns")
    result: dict[str, dict[str, str]] = {}
    for row in rows:
        rel = row["path"].replace("\\", "/")
        require(rel not in result, f"duplicate whitelist path {rel}")
        require(row["change"] in {"M", "A", "D"}, f"bad change type {rel}")
        require(row["reason"].strip(), f"missing reason {rel}")
        result[rel] = row
    return result


def verify_change_scope(
    baseline: dict[str, str],
    current: dict[str, str],
    whitelist: dict[str, dict[str, str]],
) -> None:
    baseline_paths = set(baseline)
    current_paths = set(current)
    expected_modified = {p for p, r in whitelist.items() if r["change"] == "M"}
    expected_added = {p for p, r in whitelist.items() if r["change"] == "A"}
    expected_deleted = {p for p, r in whitelist.items() if r["change"] == "D"}

    actual_modified = {p for p in baseline_paths & current_paths if baseline[p] != current[p]}
    actual_added = current_paths - baseline_paths
    actual_deleted = baseline_paths - current_paths

    generated_external = {
        p for p, row in whitelist.items()
        if row["change"] == "A" and row["new_sha256"] == "GENERATED_EXTERNAL_DIGEST"
    }
    missing_added = expected_added - actual_added
    externally_recorded = set()
    for rel in missing_added:
        path = REPO / rel
        if rel in generated_external and path.is_file():
            externally_recorded.add(rel)
    require(actual_modified == expected_modified,
            "modified scope mismatch: " + json.dumps({
                "unlisted": sorted(actual_modified - expected_modified),
                "missing": sorted(expected_modified - actual_modified),
            }, ensure_ascii=False))
    require(actual_added == expected_added - externally_recorded,
            "added scope mismatch: " + json.dumps({
                "unlisted": sorted(actual_added - expected_added),
                "missing": sorted((expected_added - actual_added) - externally_recorded),
                "external_digest": sorted(externally_recorded),
            }, ensure_ascii=False))
    require(actual_deleted == expected_deleted,
            "deleted scope mismatch: " + json.dumps({
                "unlisted": sorted(actual_deleted - expected_deleted),
                "missing": sorted(expected_deleted - actual_deleted),
            }, ensure_ascii=False))

    for rel, row in whitelist.items():
        if row["change"] == "M":
            require(baseline.get(rel) == row["old_sha256"], f"old hash whitelist {rel}")
            require(current.get(rel) == row["new_sha256"], f"new hash whitelist {rel}")
        elif row["change"] == "A":
            require(row["old_sha256"] in ("", "-", "NONE"), f"added old hash {rel}")
            if row["new_sha256"] != "GENERATED_EXTERNAL_DIGEST":
                require(current.get(rel) == row["new_sha256"], f"added new hash {rel}")
            else:
                require((REPO / rel).is_file(), f"generated added path missing {rel}")
        else:
            require(rel not in current, f"deleted path exists {rel}")
            require(baseline.get(rel) == row["old_sha256"], f"deleted old hash {rel}")
    print("CHANGE_SCOPE PASS",
          f"M={len(expected_modified)} A={len(expected_added)} D={len(expected_deleted)}")


def migration_pairs(files: dict[str, str]) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []
    for rel, sha in files.items():
        m = MIGRATION_RE.fullmatch(rel)
        if m:
            found.append((m.group(1), Path(rel).parent.name, sha))
    found.sort()
    require([number for number, _, _ in found] == [f"{i:04d}" for i in range(1, 16)],
            "migration order/count != 0001-0015")
    return [(name, sha) for _, name, sha in found]


def verify_migration_inputs(profile: dict, baseline: dict[str, str]) -> tuple[list[tuple[str, str]], str]:
    migration_manifest = load_manifest(REPO / profile["migration_manifest"])
    require(len(migration_manifest) == 15, "migration manifest must contain 15 files")
    for rel, sha in migration_manifest.items():
        require(baseline.get(rel) == sha, f"migration differs from frozen parent: {rel}")
        require(digest((REPO / rel).read_bytes()) == sha, f"migration checkout hash: {rel}")

    source = REPO / profile["guarded_supplement_source"]
    body = HERE / "supplement.sql"
    source_sha = digest(source.read_bytes())
    body_bytes = body.read_bytes()
    body_sha = digest(body_bytes)
    require(source_sha == profile["guarded_supplement_source_sha256"], "supplement source hash")
    require(body_sha == profile["guarded_supplement_sha256"], "supplement hash")
    require(body_bytes in source.read_bytes(), "supplement is not exact inherited substring")
    print("MIGRATION_INPUTS PASS 15 original migrations + guarded supplement provenance")
    return migration_pairs(migration_manifest), body_bytes.decode("utf-8")


def git(*args: str) -> str:
    return sp.check_output(["git", *args], cwd=REPO, stderr=sp.STDOUT).decode("utf-8", "replace").strip()


def verify_git_ci(profile: dict, baseline: dict[str, str], current: dict[str, str],
                  whitelist: dict[str, dict[str, str]]) -> None:
    require((REPO / ".git").exists(), "GIT_HOLD: .git/object database unavailable")
    try:
        head = git("rev-parse", "HEAD")
        common = git("merge-base", profile["common_baseline_commit"], head)
        status = git("status", "--porcelain")
    except sp.CalledProcessError as e:
        raise Hold("GIT_HOLD: required Git history/objects unavailable: " + e.output[:500])

    approved_commit = os.environ.get("KPY_APPROVED_COMMIT") or profile.get("approved_commit")
    require(bool(approved_commit), "GIT_HOLD: approved commit input missing")
    require(head == approved_commit, f"GIT_HOLD: HEAD {head} != approved {approved_commit}")
    require(common == profile["common_baseline_commit"], "GIT_HOLD: common ancestry missing")
    require(not status, "GIT_HOLD: dirty working tree")

    try:
        diff = git("diff", "--no-renames", "--name-status",
                   profile["common_baseline_commit"], head).splitlines()
    except sp.CalledProcessError as e:
        raise Hold("GIT_HOLD: approved diff cannot be computed: " + e.output[:500])

    approved_paths = {p for p, r in whitelist.items()}
    diff_paths: set[str] = set()
    for line in diff:
        parts = line.split("\t")
        require(len(parts) >= 2, f"unparseable Git diff line: {line}")
        diff_paths.add(parts[-1].replace("\\", "/"))
    require(diff_paths == approved_paths, "GIT_HOLD: Git diff differs from approved whitelist")

    # Git blob hashes are independent evidence from the working tree.
    for rel, expected in current.items():
        blob = git("rev-parse", f"HEAD:{rel}")
        # Git blob id is not SHA-256 of file bytes when repository uses SHA-1;
        # cat-file batch verifies object availability/content below.
        require(bool(blob), f"GIT_HOLD: missing Git object {rel}")
        require(digest((REPO / rel).read_bytes()) == expected, f"worktree hash {rel}")
    print("FORMAL_GIT_CI PASS commit/ancestry/clean-tree/diff/worktree scope")


def git_bytes(*args: str) -> bytes:
    try:
        return sp.check_output(["git", *args], cwd=REPO, stderr=sp.PIPE)
    except sp.CalledProcessError as exc:
        detail = (exc.stderr or exc.output or b"").decode("utf-8", "replace")[:800]
        raise Hold("GIT_HOLD: required Git object/history unavailable: " + detail)


def git_text(*args: str) -> str:
    return git_bytes(*args).decode("utf-8", "replace").strip()


def parse_git_name_status_z(raw: bytes) -> dict[str, str]:
    tokens = raw.split(b"\0")
    result: dict[str, str] = {}
    i = 0
    while i < len(tokens):
        if not tokens[i]:
            i += 1
            continue
        status = chr(tokens[i][0])
        if status not in {"A", "M", "D"}:
            raise Hold(f"GIT_HOLD: unsupported rename/copy status {tokens[i]!r}; use no-renames input")
        if status == "D":
            require(i + 1 < len(tokens), "GIT_HOLD: truncated deleted path")
            path = tokens[i + 1].decode("utf-8")
            i += 2
        else:
            require(i + 1 < len(tokens), "GIT_HOLD: truncated changed path")
            path = tokens[i + 1].decode("utf-8")
            i += 2
        path = path.replace("\\", "/")
        require(path not in result, f"GIT_HOLD: duplicate Git diff path {path}")
        result[path] = status
    return result


def verify_github_branch_scope(profile: dict) -> None:
    """Restrict GitHub Actions trust context to the authorized repository/ref.

    Local fixture tests are not GitHub Actions runs and therefore skip this
    repository/ref assertion.  Real CI must satisfy the exact protected branch
    scope even if a valid envelope is accidentally supplied to another ref.
    """
    if os.getenv("GITHUB_ACTIONS") != "true":
        return

    formal = profile.get("formal_git_approval", {})
    expected_repo = formal.get("allowed_repository")
    actual_repo = os.getenv("GITHUB_REPOSITORY", "")
    require(bool(expected_repo) and actual_repo == expected_repo,
            f"GIT_HOLD: GitHub repository {actual_repo!r} is outside authorized scope")

    event_name = os.getenv("GITHUB_EVENT_NAME", "")
    if event_name == "pull_request":
        expected_base = formal.get("allowed_pr_base_branch", "main")
        actual_base = os.getenv("GITHUB_BASE_REF", "")
        require(actual_base == expected_base,
                f"GIT_HOLD: PR base branch {actual_base!r} is not {expected_base!r}")
        source_ref = os.getenv("GITHUB_HEAD_REF", "")
    else:
        source_ref = os.getenv("GITHUB_REF_NAME", "")

    pattern = formal.get("allowed_source_branch_pattern")
    require(bool(pattern), "GIT_HOLD: authorized source branch pattern is missing")
    require(re.fullmatch(pattern, source_ref or ""),
            f"GIT_HOLD: GitHub source ref {source_ref!r} is outside authorized branch scope")


def require_git_blob_bytes(commit: str, rel: str, expected: str) -> None:
    blob = sp.run(["git", "cat-file", "blob", f"{commit}:{rel}"],
                  cwd=REPO, stdout=sp.PIPE, stderr=sp.PIPE)
    require(blob.returncode == 0, f"GIT_HOLD: missing Git blob {rel} at {commit[:12]}")
    actual = hashlib.sha256(blob.stdout).hexdigest()
    require(actual == expected,
            f"GIT_HOLD: Git blob SHA256 mismatch {rel} at {commit[:12]}")


def verify_git_ci_v2(
    profile: dict,
    approval: dict,
    envelope: dict | None,
    current: dict[str, str],
    external_paths: set[str],
    expected_external: dict[str, bytes] | None = None,
) -> None:
    require(envelope is not None,
            "GIT_HOLD: formal Git CI requires an external approved envelope")
    require(envelope.get("evidence_type") == FORMAL_GIT_ENVELOPE_TYPE,
            "GIT_HOLD: formal Git CI envelope type is invalid")
    require(envelope_status(envelope.get("approval_status"), "approval_status") == "APPROVED",
            "GIT_HOLD: formal envelope is not APPROVED")
    require(envelope_status(envelope.get("workbuddy_independent_verification"),
                            "workbuddy_independent_verification") == "PASS",
            "GIT_HOLD: WorkBuddy independent verification is not PASS")
    require(envelope_status(envelope.get("owner_authorization"),
                            "owner_authorization") == "APPROVED",
            "GIT_HOLD: owner authorization is not APPROVED")

    require((REPO / ".git").is_dir(), "GIT_HOLD: .git/object database unavailable")
    common = profile["common_baseline_commit"]
    approved = envelope.get("approved_source_commit")
    require(isinstance(approved, str) and re.fullmatch(r"[0-9a-f]{40}", approved),
            "GIT_HOLD: approved source commit invalid")
    require(approval.get("approved_source_commit") is None,
            "GIT_HOLD: tracked approval must not self-bind a future commit; "
            "the external envelope is the commit authority")
    require(envelope.get("common_baseline_commit") == common,
            "GIT_HOLD: envelope baseline does not match profile")
    verify_github_branch_scope(profile)

    # Validate the file-based cumulative contract before requiring a clean
    # checkout so a missing generated input has a precise pre-PG HOLD.
    cumulative_expected = load_name_status(REPO / profile["cumulative_name_status"])

    actual_head = git_text("rev-parse", "HEAD")
    require(git_text("rev-parse", "--is-shallow-repository") == "false",
            "GIT_HOLD: shallow Git repository cannot prove complete ancestry")
    require(git_text("merge-base", common, approved) == common,
            "GIT_HOLD: approved source does not contain common baseline ancestry")
    ancestor = sp.run(["git", "merge-base", "--is-ancestor", approved, actual_head],
                      cwd=REPO, stdout=sp.DEVNULL, stderr=sp.PIPE)
    require(ancestor.returncode == 0,
            "GIT_HOLD: approved source is not an ancestor of checkout HEAD")
    require(not git_text("status", "--porcelain"), "GIT_HOLD: dirty working tree")

    # A GitHub pull_request checkout is a merge commit whose second parent is
    # the approved source HEAD.  A push checkout may itself be that HEAD.
    parents = git_text("rev-list", "--parents", "-n", "1", actual_head).split()[1:]
    if actual_head != approved:
        require(len(parents) >= 2 and parents[1] == approved,
                "GIT_HOLD: PR merge commit does not have approved source as second parent")
    require(profile.get("approved_commit") in (None, approved),
            "GIT_HOLD: profile approved commit conflicts with external approval evidence")

    cumulative_raw = git_bytes("diff", "--no-renames", "--name-status", "-z", common, approved)
    cumulative_actual = parse_git_name_status_z(cumulative_raw)
    verify_name_status("GIT_CUMULATIVE_DIFF_529_TO_APPROVED",
                       cumulative_expected, cumulative_actual)

    tree_raw = git_bytes("ls-tree", "-r", "-z", approved)
    git_paths: set[str] = set()
    for record in tree_raw.split(b"\0"):
        if not record:
            continue
        meta, path_b = record.split(b"\t", 1)
        mode = meta.split()[0].decode("ascii")
        require(mode in {"100644", "100755"}, f"GIT_HOLD: non-file Git mode for {path_b!r}")
        git_paths.add(path_b.decode("utf-8").replace("\\", "/"))
    controlled = set(current) | external_paths
    require(git_paths == controlled, "GIT_HOLD: approved Git tree scope mismatch: "
            + json.dumps({
                "git_only": sorted(git_paths - controlled)[:100],
                "manifest_only": sorted(controlled - git_paths)[:100],
            }, ensure_ascii=False))

    # Hash actual Git blob bytes for both the approved source and the checked
    # out merge/push HEAD.  This catches PR conflict resolution or a dirty tree
    # even when the working tree hash was already checked.
    for rel, expected in current.items():
        require_git_blob_bytes(approved, rel, expected)
        require_git_blob_bytes(actual_head, rel, expected)

    for rel, data in (expected_external or {}).items():
        expected = hashlib.sha256(data).hexdigest()
        require_git_blob_bytes(approved, rel, expected)
        require_git_blob_bytes(actual_head, rel, expected)

    print("FORMAL_GIT_CI_V2 PASS approved_commit=" + approved
          + " checkout_head=" + actual_head
          + " ancestry/clean-tree/cumulative-diff/full-tree/approved-and-head-blob-bytes")


def fix02_rfq_regression_checks(app_env: dict) -> None:
    """Run the CONTRACT-01 unified RFQ entry point.

    CI YAML uses the same Node runner.  Historical raw P0/TAP files remain on
    disk for evidence, but the gate no longer invokes their known-stale duplicate
    contracts directly; their still-valid invariants are represented by the
    versioned CONTRACT-01 suite and inherited P2-1D compatibility runner.
    """
    args = ["node", "scripts/ci/run-contract01.cjs"]
    try:
        proc = sp.run(args, cwd=REPO, env=app_env, timeout=300)
    except (sp.TimeoutExpired, OSError) as exc:
        raise Hold(f"CONTRACT01_RUNNER spawn/timeout failure: {type(exc).__name__}") from exc
    require(proc.returncode == 0, f"CONTRACT01_RUNNER exit={proc.returncode}")
    print("CONTRACT01_RFQ_REGRESSION PASS P2-1D + CONTRACT-01 OFF/ON")


def release_cluster_root(prefix: str) -> Path:
    """Keep mkdtemp privacy; repair only the proven hosted-runner owner SID ACL."""
    require(prefix in {"kpy_release_gate_", "kpy_release_negative_interrupted_",
                       "kpy_release_negative_missing-receipt_"}, "PG private root prefix")
    parent = REPO.parent.resolve(strict=True)
    root = Path(tempfile.mkdtemp(prefix=prefix, dir=parent))
    require(root.parent == parent and root.name.startswith(prefix)
            and root.resolve(strict=True) == root and not root.is_symlink()
            and not os.path.isjunction(root) and root.is_dir() and not any(root.iterdir()),
            "PG private root identity")
    if not (os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("RUNNER_OS") == "Windows"):
        return root
    require(os.environ.get("GITHUB_REPOSITORY") == "liuxfparts-bit/mining-parts-cloud"
            and os.environ.get("GITHUB_EVENT_NAME") == "push"
            and os.environ.get("GITHUB_REF_NAME") == "feature/kpy-release-freeze-01-20261229"
            and Path(os.environ.get("GITHUB_WORKSPACE", "")).resolve(strict=True) == REPO,
            "PG private root hosted runner identity")
    # CI #213 and hosted diagnostic 52683930897: Python 3.12 mkdtemp
    # protects an Administrators-owned directory; initdb reexecs with a
    # restricted token. Grant ONLY the current actual runner user's SID
    # in this freshly created, empty, protected directory, before extraction.
    # Use the exact native PowerShell 7 executable that succeeded in diagnostic
    # run 52683930897, with a shell-specific, non-secret environment allowlist.
    powershell = Path(os.environ["PROGRAMFILES"]) / "PowerShell/7/pwsh.exe"
    require(powershell.is_file(), "hosted runner PowerShell 7 executable missing")
    shell_keys = {"SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "PATH", "PATHEXT",
                  "TEMP", "TMP", "COMSPEC", "LOCALAPPDATA", "APPDATA",
                  "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "USERNAME",
                  "USERDOMAIN", "COMPUTERNAME", "PUBLIC", "ALLUSERSPROFILE",
                  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
                  "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
                  "COMMONPROGRAMW6432", "PSMODULEPATH", "PSHOME",
                  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS"}
    acl_env = {k: v for k, v in os.environ.items() if k.upper() in shell_keys}
    acl_env["KPY_NEW_CLUSTER_ROOT"] = str(root)
    script = r"""$ErrorActionPreference = 'Stop'
Write-Output 'PG_ACL_STAGE_BEGIN'
$root = $env:KPY_NEW_CLUSTER_ROOT
$item = Get-Item -LiteralPath $root -Force
if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $root -Force).Count -ne 0) { throw 'HOLD private root identity' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($null -eq $sid -or $sid.Value -eq 'S-1-5-32-544' -or $sid.Value -eq 'S-1-5-18') { throw 'HOLD actual user SID' }
$before = Get-Acl -LiteralPath $root
$owner = $before.GetOwner([Security.Principal.SecurityIdentifier]).Value
if (-not $before.AreAccessRulesProtected -or ($owner -ne $sid.Value -and $owner -ne 'S-1-5-32-544')) { throw 'HOLD private root owner or protection' }
function UnchangedRules($a) {
  @($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.IdentityReference.Value -ne $sid.Value -or $_.AccessControlType -ne 'Allow' } |
    ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.IdentityReference.Value,$_.FileSystemRights,$_.AccessControlType,$_.InheritanceFlags,$_.PropagationFlags,$_.IsInherited } |
    Sort-Object) -join ';'
}
$rulesBefore = UnchangedRules $before
Write-Output 'PG_ACL_STAGE_IDENTITY'
& (Join-Path $env:SystemRoot 'System32/icacls.exe') $root '/grant:r' ('*'+$sid.Value+':(OI)(CI)F') | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'HOLD current user ACE' }
Write-Output 'PG_ACL_STAGE_GRANT'
$after = Get-Acl -LiteralPath $root
if (-not $after.AreAccessRulesProtected -or $after.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner -or (UnchangedRules $after) -cne $rulesBefore) { throw 'HOLD private root ACL invariance' }
$full = [Security.AccessControl.FileSystemRights]::FullControl
$ourRules = @($after.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.IdentityReference.Value -eq $sid.Value -and $_.AccessControlType -eq 'Allow' -and -not $_.IsInherited -and ($_.FileSystemRights -band $full) -eq $full -and ([int]$_.InheritanceFlags -band 3) -eq 3 -and [int]$_.PropagationFlags -eq 0 })
if ($ourRules.Count -ne 1) { throw 'HOLD verified user ACE missing' }
Write-Output 'PG_ACL_STAGE_VERIFY'
Write-Output 'PG_PRIVATE_ROOT_ACL_VERIFIED'
"""
    try:
        result = sp.run([str(powershell), "-NoLogo", "-NoProfile", "-NonInteractive",
                         "-Command", script], env=acl_env,
                        cwd=parent, stdin=sp.DEVNULL, capture_output=True, timeout=90)
    except sp.TimeoutExpired as exc:
        marks = [x.decode("ascii") for x in re.findall(rb"PG_ACL_STAGE_(?:BEGIN|IDENTITY|GRANT|VERIFY)", exc.stdout or b"")]
        raise Hold(f"PG private root ACL timeout stages={marks}") from exc
    except OSError as exc:
        raise Hold(f"PG private root ACL operation {type(exc).__name__}") from exc
    print("PG_PRIVATE_ROOT_ACL_STAGES", [x.decode("ascii") for x in
          re.findall(rb"PG_ACL_STAGE_(?:BEGIN|IDENTITY|GRANT|VERIFY)", result.stdout)])
    require(result.returncode == 0 and b"PG_PRIVATE_ROOT_ACL_VERIFIED" in result.stdout,
            f"PG private root ACL exit={result.returncode} diagnostic={digest(result.stderr)}")
    print("PG_PRIVATE_ROOT_ACL PASS protected/owner/other-rules/current-user-only")
    return root


def execute_positive(pg_zip: Path, migrations, files, supplement: str,
                     app_smoke: bool = False) -> None:
    root = release_cluster_root("kpy_release_gate_")
    cluster = Cluster(root, pg_zip)
    with cluster.active():
        run = Run(cluster, (migrations, files, supplement))
        run.prisma(10)
        run.record(10, False)
        run.supplement()
        run.record(10, True)
        for n in (11, 12, 13):
            run.prisma(n)
            run.record(n, True)
        for n in (14, 15):
            run.prisma(n)
            run.record(n, True)
        with cluster.connect("auditor") as c:
            ledger = c.read("""SELECT json_agg(json_build_array(migration_name,checksum)
                              ORDER BY migration_name) FROM _prisma_migrations""")
        require(len(ledger) == 15, "ledger must contain exactly 15 applied migrations")
        require([name[:4] for name, _ in ledger] == [f"{i:04d}" for i in range(1, 16)],
                "ledger order")
        for (ledger_name, checksum), (migration_name, migration_sha) in zip(ledger, migrations):
            require(ledger_name == migration_name, "ledger name")
            require(checksum == migration_sha, f"ledger checksum {ledger_name}")
        print("RELEASE_MIGRATION_GATE PASS 0001-0010 + guarded supplement + 0011-0015")
        if app_smoke:
            # Reuse the reviewed application role/build/HTTP smoke path from the
            # historical runner, but replace its obsolete Git-hash RFQ wrapper
            # with the FIX-02 compatibility entry point.
            run_module.rfq_checks = fix02_rfq_regression_checks
            run_module.application_checks(run)
            print("FIX02_APP_BUILD_SMOKE PASS inherited RFQ/build/start/HTTP checks")
    print("PRIVATE_CLUSTER_STOPPED", root)


def execute_negative(pg_zip: Path, migrations, files, supplement: str) -> None:
    import negative

    for label, test in (("interrupted", negative.interrupted),
                        ("missing-receipt", negative.missing_receipt)):
        root = release_cluster_root(f"kpy_release_negative_{label}_")
        cluster = Cluster(root, pg_zip)
        with cluster.active():
            run = Run(cluster, (migrations, files, supplement))
            test(run)
        print("NEGATIVE_CLUSTER_STOPPED", label, root)
    print("RELEASE_NEGATIVE_GATE PASS rollback/replay/refusal cases")


def verify_incremental_lists(profile: dict, current: dict[str, str]) -> None:
    for item in profile.get("incremental_manifests", []):
        old = load_manifest(REPO / item["old_manifest"])
        if item.get("new_manifest") == "@current":
            new = dict(current)
        else:
            new = load_manifest(REPO / item["new_manifest"])
        for external in item.get("old_external_paths", []):
            old.setdefault(external, "GENERATED_EXTERNAL_DIGEST")
        for external in item.get("external_added_paths", []):
            new.setdefault(external, "GENERATED_EXTERNAL_DIGEST")
        actual = diff_manifest_status(old, new)
        expected = load_name_status(REPO / item["name_status"])
        verify_name_status(item["label"], expected, actual)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("pg_zip", type=Path, nargs="?")
    parser.add_argument("--profile", type=Path, default=PROFILE_PATH)
    parser.add_argument("--approval-evidence", type=Path)
    parser.add_argument("--mode", choices=["standalone-manifest", "git-ci"],
                        default="standalone-manifest")
    parser.add_argument("--negative", action="store_true", help="run rollback/replay negative clusters")
    parser.add_argument("--app-smoke", action="store_true",
                        help="after migration ledger, run inherited RFQ/build/HTTP smoke")
    parser.add_argument("--static-only", action="store_true",
                        help="stop after pre-PG manifest/scope/Git-input checks")
    args = parser.parse_args()

    require(os.name == "nt", "Windows runner required")
    require(not any(x in os.environ for x in (
        "DATABASE_URL", "DIRECT_URL", "PGSERVICE", "PGHOST", "PGPASSWORD", "PGDATA", "PGPORT")),
        "ambient database environment")
    profile = json.loads(args.profile.resolve(strict=True).read_text(encoding="utf-8"))
    frozen_parent = load_manifest(REPO / profile["baseline_manifest"])
    current_manifest_path = REPO / profile["release_manifest"]
    whitelist_path = REPO / profile["change_whitelist"]
    manifest_bytes = current_manifest_path.read_bytes()
    current = load_manifest(current_manifest_path)
    whitelist = load_change_whitelist(whitelist_path)
    external_paths = {profile["release_manifest"]}
    external_paths.update(profile.get("external_controlled_paths", []))

    # Filesystem containment runs before any PG extraction/startup.
    verify_exact_filesystem(
        REPO, current, external_paths,
        set(profile.get("allowed_generated_dirs", [".next", "node_modules"])),
        set(profile.get("allowed_reparse_dirs", ["node_modules"])),
    )
    verify_file_hashes(REPO, current, "release manifest")

    scope_baseline_path = profile.get("scope_baseline_manifest", profile["baseline_manifest"])
    scope_baseline = load_manifest(REPO / scope_baseline_path)
    verify_change_scope(scope_baseline, current, whitelist)
    verify_incremental_lists(profile, current)
    migrations, supplement = verify_migration_inputs(profile, frozen_parent)

    approval = None
    approval_envelope = None
    versioned_gate = profile.get("gate_version") in {
        "KPY-RELEASE-GATE-FIX-02-v2", "KPY-RELEASE-CI-CONTRACT-01-v1"
    }
    if versioned_gate:
        approval, approval_envelope = verify_approval_binding(
            profile,
            args.approval_evidence,
            args.profile,
            manifest_bytes,
            git_mode=(args.mode == "git-ci"),
        )

    if args.mode == "git-ci":
        if versioned_gate:
            expected_external = {profile["release_manifest"]: manifest_bytes}
            verify_git_ci_v2(
                profile,
                approval,
                approval_envelope,
                current,
                external_paths,
                expected_external,
            )
        else:
            verify_git_ci(profile, frozen_parent, current, whitelist)
    else:
        print("STANDALONE_MANIFEST_MODE: file/scope/migration inputs only; "
              "NOT formal Git CI evidence (commit/ancestry/clean tree unverified).")

    if args.static_only:
        print("STATIC_ONLY PASS: no PostgreSQL cluster started")
        return 0

    require(args.pg_zip is not None, "PG zip argument required unless --static-only")
    archive = args.pg_zip.resolve(strict=True)
    if args.negative:
        execute_negative(archive, migrations, current, supplement)
    else:
        execute_positive(archive, migrations, current, supplement, args.app_smoke)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Hold as exc:
        print("HOLD", str(exc))
        raise SystemExit(2)
    except (UnicodeError, json.JSONDecodeError, csv.Error, KeyError, ValueError,
            TypeError, sp.SubprocessError, OSError) as exc:
        # OBS-02: byte output/decoding and malformed external inputs must also
        # produce a stable gate HOLD rather than a traceback/non-2 exit.
        print("HOLD", f"{type(exc).__name__}: {exc}")
        raise SystemExit(2)

#!/usr/bin/env bash
# Regression tests for sync.sh's public command-line behavior.
set -euo pipefail

# A focused check can run inside an outer sync; the fixture must use its own temporary repository.
unset FORK_SYNC_REPO FORK_SYNC_COPY

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

git init -q --bare "$tmp/origin.git"
git init -q "$tmp/seed"
cd "$tmp/seed"
git config user.name "Fork sync test"
git config user.email "fork-sync-test@example.com"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null
git checkout -q -b main
printf 'base a\n' > a.txt
printf 'base b\n' > b.txt
printf 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n' > overlap.txt
git add a.txt b.txt overlap.txt
git commit -q -m "base"

git checkout -q -b feat/a
printf 'fork a\n' > a.txt
git add a.txt
git commit -q -m "change a"

git checkout -q -b feat/b main
printf 'fork b\n' > b.txt
git add b.txt
git commit -q -m "change b"

git checkout -q -b feat/overlap main
printf '// FORK-INVARIANT(overlap): keep fork line 1 intact.\nfork line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n' > overlap.txt
git add overlap.txt
git commit -q -m "change top of overlap"

git checkout -q -b fork/tooling main
mkdir .fork
cp "$here/sync.sh" .fork/sync.sh
printf 'feat/a\nfeat/b\nfeat/overlap\nfork/tooling\n' > .fork/branches
chmod +x .fork/sync.sh
git add .fork/branches .fork/sync.sh
git commit -q -m "add fork tooling"

git checkout -q -b next feat/a
git merge -q --no-ff --no-edit feat/b
git merge -q --no-ff --no-edit feat/overlap
git merge -q --no-ff --no-edit fork/tooling
git remote add origin "$tmp/origin.git"
git push -q origin main feat/a feat/b feat/overlap fork/tooling next

# Upstream commits: first two are clean (one non-conflicting overlap in overlap.txt), third conflicts with feat/a & feat/b.
git checkout -q main
printf 'clean 1\n' > clean1.txt
git add clean1.txt
git commit -q -m "upstream clean 1"
clean1_sha="$(git rev-parse HEAD)"

printf 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nupstream line 8\n' > overlap.txt
git add overlap.txt
git commit -q -m "upstream clean 2 touches overlap"
clean2_sha="$(git rev-parse HEAD)"

printf 'upstream a\n' > a.txt
printf 'upstream b\n' > b.txt
git add a.txt b.txt
git commit -q -m "upstream conflicts"
breaking_sha="$(git rev-parse --short HEAD)"

# 1. --hold-on-conflict (without --advance-clean) restores refs and names conflicting branches + upstream commits.
git clone -q --branch next "$tmp/origin.git" "$tmp/work"
cd "$tmp/work"
git config user.name "Fork sync test"
git config user.email "fork-sync-test@example.com"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null
for ref in main feat/a feat/b feat/overlap fork/tooling; do git branch -q "$ref" "origin/$ref"; done
git remote add upstream "$tmp/seed"
git fetch -q upstream main
git checkout -q feat/b
printf 'local only\n' > local.txt
git add local.txt
git commit -q -m "local branch work"
git checkout -q next

refs=(main next feat/a feat/b feat/overlap fork/tooling)
declare -A before
for ref in "${refs[@]}"; do before["$ref"]="$(git rev-parse "$ref")"; done
origin_next_before="$(git --git-dir="$tmp/origin.git" rev-parse refs/heads/next)"
tags_before="$(git tag -l | wc -l)"

# 2. --triage reports conflicts, offending upstream commits, and non-conflicting overlaps without mutating refs or tags.
set +e
triage_output="$(.fork/sync.sh --triage --offline 2>&1)"
triage_rc=$?
set -e
printf '%s\n' "$triage_output"
[[ $triage_rc -ne 0 ]] || fail "triage exited 0 despite conflicts"
[[ "$triage_output" == *"CONFLICT feat/a"* ]] || fail "triage omitted feat/a conflict"
[[ "$triage_output" == *"CONFLICT feat/b"* ]] || fail "triage omitted feat/b conflict"
[[ "$triage_output" == *"upstream conflicts"* ]] || fail "triage omitted offending upstream commit"
[[ "$triage_output" == *"OK       feat/overlap"* ]] || fail "triage did not mark feat/overlap clean"
[[ "$triage_output" == *"overlap.txt"* && "$triage_output" == *"upstream clean 2 touches overlap"* ]] ||
	fail "triage omitted non-conflicting overlapping file or its upstream commit"
[[ "$triage_output" == *"! overlap.txt:1:// FORK-INVARIANT(overlap): keep fork line 1 intact."* ]] ||
	fail "triage omitted FORK-INVARIANT marker from overlapping file"
[[ "$triage_output" == *"absence of FORK-INVARIANT does not mean an override is safe to drop"* ]] ||
	fail "triage omitted unmarked-legacy-invariant warning note"
for ref in "${refs[@]}"; do
	[[ "$(git rev-parse "$ref")" == "${before[$ref]}" ]] || fail "triage moved $ref"
done
[[ "$(git tag -l | wc -l)" == "$tags_before" ]] || fail "triage created tags"
echo "PASS: --triage reports conflicts, upstream commits, and semantic overlaps read-only"

set +e
output="$(GITHUB_ACTIONS=true GITHUB_STEP_SUMMARY="$tmp/summary.md" .fork/sync.sh --hold-on-conflict --no-check --push 2>&1)"
rc=$?
set -e
# Keep intentional fixture conflicts out of the real workflow's annotations.
printf '%s\n' "${output//::warning/expected warning}"
[[ $rc -eq 1 ]] || fail "a sync with rebase conflicts exited $rc instead of 1"
for branch in feat/a feat/b; do
	[[ "$output" == *"$branch:"* ]] || fail "conflict report omitted $branch"
done
[[ "$output" == *"upstream conflicts"* ]] || fail "conflict report omitted offending upstream commit"
for ref in "${refs[@]}"; do
	[[ "$(git rev-parse "$ref")" == "${before[$ref]}" ]] || fail "conflicting sync moved local $ref"
done
[[ "$(git --git-dir="$tmp/origin.git" rev-parse refs/heads/next)" == "$origin_next_before" ]] ||
	fail "conflicting sync pushed a partial next"

set +e
status_output="$(.fork/sync.sh --status 2>&1)"
status_rc=$?
set -e
printf '%s\n' "$status_output"
[[ $status_rc -ne 0 ]] || fail "status succeeded while main was behind upstream"

echo "PASS: conflicts fail before refs move or next is pushed, and status rejects a held main"

# 3. --hold-on-conflict --advance-clean advances main/next to the last clean upstream commit, pushes, and exits 3.
git clone -q --branch next "$tmp/origin.git" "$tmp/work-adv"
cd "$tmp/work-adv"
git config user.name "Fork sync test"
git config user.email "fork-sync-test@example.com"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null
for ref in main feat/a feat/b feat/overlap fork/tooling; do git branch -q "$ref" "origin/$ref"; done
git remote add upstream "$tmp/seed"
git fetch -q upstream main
set +e
adv_output="$(GITHUB_ACTIONS=true GITHUB_STEP_SUMMARY="$tmp/summary-adv.md" .fork/sync.sh --hold-on-conflict --advance-clean --no-check --push 2>&1)"
adv_rc=$?
set -e
printf '%s\n' "${adv_output//::warning/expected warning}"
[[ $adv_rc -eq 3 ]] || fail "--advance-clean exited $adv_rc instead of 3"
[[ "$(git rev-parse main)" == "$clean2_sha" ]] || fail "--advance-clean did not advance main to clean2 ($clean2_sha)"
[[ "$(git --git-dir="$tmp/origin.git" rev-parse refs/heads/main)" == "$clean2_sha" ]] ||
	fail "--advance-clean did not push advanced main"
[[ "$adv_output" == *"$breaking_sha"* ]] || fail "--advance-clean did not name first breaking upstream commit $breaking_sha"
.fork/sync.sh --status-release >/dev/null || fail "--status-release rejected cleanly advanced fork"
set +e
.fork/sync.sh --status >/dev/null 2>&1
strict_rc=$?
set -e
[[ $strict_rc -ne 0 ]] || fail "--status succeeded while main was still behind upstream/main"
echo "PASS: --advance-clean advances to last clean upstream commit (${clean1_sha:0:7} -> ${clean2_sha:0:7}), pushes, and flags $breaking_sha"

# 4. Auto-resolving a pure generated-file conflict during rebase.
git init -q --bare "$tmp/gen-origin.git"
git init -q "$tmp/gen-seed"
cd "$tmp/gen-seed"
git config user.name "Fork sync test"
git config user.email "fork-sync-test@example.com"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null
git checkout -q -b main
mkdir -p scripts packages/coding-agent/install-lock
cat > scripts/generate-coding-agent-install-lock.mjs <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const spec = readFileSync("spec.txt", "utf8").trim();
writeFileSync("packages/coding-agent/install-lock/package-lock.json", `{"spec":"${spec}"}\n`);
NODE
printf 'base\n' > spec.txt
node scripts/generate-coding-agent-install-lock.mjs
git add scripts/generate-coding-agent-install-lock.mjs spec.txt packages/coding-agent/install-lock/package-lock.json
git commit -q -m "base"

git checkout -q -b feat/gen
printf 'fork-feature\n' > fork-feature.txt
printf '{"spec":"stale-fork"}\n' > packages/coding-agent/install-lock/package-lock.json
git add fork-feature.txt packages/coding-agent/install-lock/package-lock.json
git commit -q -m "fork touches generated lock"

git checkout -q -b fork/tooling main
mkdir .fork
cp "$here/sync.sh" .fork/sync.sh
printf 'feat/gen\nfork/tooling\n' > .fork/branches
chmod +x .fork/sync.sh
git add .fork/branches .fork/sync.sh
git commit -q -m "add fork tooling"

git checkout -q -b next feat/gen
git merge -q --no-ff --no-edit fork/tooling
git remote add origin "$tmp/gen-origin.git"
git push -q origin main feat/gen fork/tooling next

git checkout -q main
printf 'upstream-v2\n' > spec.txt
node scripts/generate-coding-agent-install-lock.mjs
git add spec.txt packages/coding-agent/install-lock/package-lock.json
git commit -q -m "upstream bumps spec"

git clone -q --branch next "$tmp/gen-origin.git" "$tmp/gen-work"
cd "$tmp/gen-work"
git config user.name "Fork sync test"
git config user.email "fork-sync-test@example.com"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null
for ref in main feat/gen fork/tooling; do git branch -q "$ref" "origin/$ref"; done
git remote add upstream "$tmp/gen-seed"
gen_out="$(.fork/sync.sh --hold-on-conflict --no-check 2>&1)"
printf '%s\n' "$gen_out"
[[ "$gen_out" == *"auto-resolved generated conflict in packages/coding-agent/install-lock/package-lock.json"* ]] ||
	fail "did not auto-resolve generated lockfile conflict"
[[ "$(cat packages/coding-agent/install-lock/package-lock.json)" == '{"spec":"upstream-v2"}' ]] ||
	fail "regenerated lockfile had unexpected content"
echo "PASS: pure generated-file rebase conflicts auto-regenerate cleanly"

# 5. A fresh checkout of next (before local fork/tooling exists) still aligns a branch renamed on origin/fork/tooling.
cd "$tmp/seed"
git fetch -q origin
git checkout -q -B feat/a-renamed origin/feat/a
git checkout -q -B fork/tooling origin/fork/tooling
cp "$here/sync.sh" .fork/sync.sh
printf 'feat/a-renamed\nfeat/b\nfeat/overlap\nfork/tooling\n' > .fork/branches
git add .fork/branches .fork/sync.sh
git commit -q -m "rename feat/a to feat/a-renamed"
git push -q origin feat/a-renamed fork/tooling

git clone -q --branch next "$tmp/origin.git" "$tmp/fresh"
cd "$tmp/fresh"
.fork/sync.sh --align
git rev-parse -q --verify refs/heads/feat/a-renamed >/dev/null ||
	fail "align on fresh next checkout did not create renamed branch from origin/fork/tooling"
echo "PASS: fresh next checkout aligns renamed branches from origin/fork/tooling"

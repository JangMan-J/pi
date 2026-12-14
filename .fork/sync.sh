#!/usr/bin/env bash
# Keep this fork's integration branch `next` consistent with `main` and the branches in `branches`.
#
#   .fork/sync.sh --status             show where main, every branch and next stand; exit 1 if next is stale or
#                                      has stray commits, a branch is not on main, or main differs from upstream
#   .fork/sync.sh --status-release     like --status, but allows main to be an ancestor of upstream/main
#   .fork/sync.sh --align              reset main, the branches and next to origin when nothing local would be lost
#   .fork/sync.sh --triage             read-only report of rebase conflicts and overlapping files vs upstream/main
#   .fork/sync.sh --rebuild-only       rebuild next from the current branch tips (no fetch, no rebase)
#   .fork/sync.sh --ship               push changed owning branches, trigger/watch fork-sync.yml, and align (local only)
#   .fork/sync.sh                      fetch upstream, fast-forward main, rebase every branch, rebuild next
#   .fork/sync.sh --upstream-rev REV   like the full sync but fast-forward main to REV instead of upstream/main
#   .fork/sync.sh --offline            full sync or triage without fetching
#   .fork/sync.sh --offline --resume   resume after resolving a rebase conflict; old next contains replaced commits
#   .fork/sync.sh --hold-on-conflict   when branches do not rebase cleanly onto the new main, restore every pre-sync
#                                      ref, report every conflict + upstream commits, and exit 1 (workflow mode)
#   .fork/sync.sh --advance-clean      with --hold-on-conflict: binary-search main..upstream and advance to the last
#                                      clean upstream commit (exits 3 after push so workflow releases it, then flags hold)
#   .fork/sync.sh --no-check           skip build/check/.fork/check.sh focused after the rebuild
#   .fork/sync.sh --no-watch           with --ship: push and trigger fork-sync.yml without waiting for completion
#   .fork/sync.sh --push               push main, next, the branches and the pre-sync tags with --force-with-lease.
#                                      GitHub Actions only (fork-sync.yml): refused on any other machine
#
# Layout: `next` starts at the first branch in `branches` and merges each following branch with
# --no-ff, in file order. Nothing is ever committed directly on `next`; the rebuild refuses if it
# finds such commits (cherry-pick them onto the owning branch first). Signed pre-sync tags record
# every tip before anything moves. Purely generated-file conflicts (lockfiles, schemas, generated docs)
# are auto-regenerated during rebase. The script refuses to run mutating modes on a dirty working tree.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# .fork/ is part of next (from fork/tooling), and a rebuild checks out branches without it, so the
# script runs from a copy of .fork/ and finds the checkout through FORK_SYNC_REPO.
if [[ -z "${FORK_SYNC_REPO:-}" ]]; then
	repo="$(cd "$here/.." && git rev-parse --show-toplevel)"
	copy="$(mktemp -d)"
	# Run the tooling as fork/tooling has it, not as the checked-out branch has it: after a change to
	# .fork/branches on fork/tooling, next still carries the old list until it is rebuilt. Commit .fork/
	# changes on fork/tooling before running them; without a local fork/tooling, use this copy.
	tooling_ref="refs/heads/fork/tooling"
	if git -C "$repo" rev-parse -q --verify "$tooling_ref" >/dev/null; then
		# A local fork/tooling with no unpushed commits that differs from origin is merely behind it.
		if git -C "$repo" rev-parse -q --verify refs/remotes/origin/fork/tooling >/dev/null &&
			[[ -z "$(git -C "$repo" rev-list --no-merges "$tooling_ref" --not --remotes=origin --tags)" ]] &&
			[[ "$(git -C "$repo" rev-parse "$tooling_ref")" != "$(git -C "$repo" rev-parse refs/remotes/origin/fork/tooling)" ]]; then
			tooling_ref="refs/remotes/origin/fork/tooling"
		fi
		git -C "$repo" archive "$tooling_ref" .fork | tar -x -C "$copy" --strip-components=1
	elif git -C "$repo" rev-parse -q --verify refs/remotes/origin/fork/tooling >/dev/null; then
		git -C "$repo" archive refs/remotes/origin/fork/tooling .fork | tar -x -C "$copy" --strip-components=1
	else
		cp -R "$here/." "$copy/"
	fi
	FORK_SYNC_REPO="$repo" FORK_SYNC_COPY="$copy" exec bash "$copy/sync.sh" "$@"
fi
repo="$FORK_SYNC_REPO"
probe_wt=""
cleanup() {
	if [[ -n "$probe_wt" ]]; then
		git -C "$repo" worktree remove --force "$probe_wt" >/dev/null 2>&1 || rm -rf "$probe_wt"
	fi
	if [[ "${FORK_SYNC_COPY:-}" == "$here" ]]; then
		rm -rf "$here"
	fi
}
trap cleanup EXIT
cd "$repo"

mode="full"
upstream_rev="upstream/main"
fetch=1
check=1
push=0
resume=0
hold=0
advance_clean=0
allow_behind=0
watch_run=1
while [[ $# -gt 0 ]]; do
	case "$1" in
		--status) mode="status"; shift ;;
		--status-release) mode="status"; allow_behind=1; shift ;;
		--rebuild-only) mode="rebuild"; shift ;;
		--align) mode="align"; shift ;;
		--triage) mode="triage"; shift ;;
		--ship) mode="ship"; shift ;;
		--upstream-rev) upstream_rev="$2"; shift 2 ;;
		--offline|--no-fetch) fetch=0; shift ;;
		--resume) resume=1; shift ;;
		--hold-on-conflict) hold=1; shift ;;
		--advance-clean) advance_clean=1; shift ;;
		--no-check) check=0; shift ;;
		--no-watch) watch_run=0; shift ;;
		--push)
			# next and main are built, pushed and released only by fork-sync.yml.
			if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
				echo "Refused: never push next or main locally. Push your owning branch (git push origin <branch>) and let fork-sync.yml build next." >&2
				exit 2
			fi
			push=1; shift ;;
		-h|--help) sed -n '2,28p' "$0"; exit 0 ;;
		*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done

mapfile -t branches < <(grep -vE '^\s*(#|$)' "$here/branches")
[[ ${#branches[@]} -ge 1 ]] || { echo "no branches listed in $here/branches" >&2; exit 2; }

short() { git rev-parse --short "$1"; }
count() { git rev-list --count "$@"; }
is_ancestor() { git merge-base --is-ancestor "$1" "$2"; }

# Revisions whose history next may carry: main, every branch tip, and the tips next was last built from.
# rebuild_next leaves the latter in its merges ("Merge branch '<b>' into next": the second parent is that
# branch's tip, the oldest such merge's first parent is the base branch's tip), so commits a branch owner
# has since rebased away are not mistaken for commits made on next.
stray_excludes() {
	local b
	printf '%s\n' ^main
	for b in "${branches[@]}"; do printf '^%s\n' "$b"; done
	git log --first-parent --merges --format='%P %s' next ^main |
		awk '/ into next$/ { print "^" $2; base = $1 } END { if (base != "") print "^" base }'
}

stray_on_next() {
	local excludes
	mapfile -t excludes < <(stray_excludes)
	count --no-merges next "${excludes[@]}"
}

missing_from_next() {
	local missing=()
	for b in "${branches[@]}"; do is_ancestor "$b" next || missing+=("$b"); done
	is_ancestor main next || missing+=("main")
	printf '%s\n' "${missing[@]:-}"
}

status() {
	local rc=0 current missing_local=()
	current="$(git branch --show-current || echo '(detached)')"
	echo "fork status ($repo)"
	for ref in main "${branches[@]}" next; do
		git rev-parse -q --verify "refs/heads/$ref" >/dev/null || missing_local+=("$ref")
	done
	if [[ ${#missing_local[@]} -gt 0 ]]; then
		echo "  missing local branches: ${missing_local[*]}"
		echo "  run .fork/sync.sh --align to create them from origin, then re-run --status"
		return 1
	fi
	if git rev-parse -q --verify upstream/main >/dev/null; then
		local ahead behind
		behind="$(count main..upstream/main)"
		printf '  %-30s %s  upstream/main has %s commit(s) main lacks\n' main "$(short main)" "$behind"
		if [[ "$behind" -gt 0 && $allow_behind -eq 0 ]]; then rc=1; fi
		# main mirrors upstream: a commit upstream lacks would ride into next under every branch.
		ahead="$(count upstream/main..main)"
		if [[ "$ahead" -gt 0 ]]; then
			printf '  %-30s %s  NOT A MIRROR: %s commit(s) upstream lacks\n' main "$(short main)" "$ahead"
			rc=1
		fi
	else
		printf '  %-30s %s  (upstream not fetched; git fetch upstream)\n' main "$(short main)"
	fi
	for b in "${branches[@]}"; do
		local rel="no origin ref"
		if git rev-parse -q --verify "origin/$b" >/dev/null; then
			rel="ahead $(count "origin/$b..$b") behind $(count "$b..origin/$b") vs origin"
		fi
		local based="on main"
		is_ancestor main "$b" || { based="NOT rebased onto main"; rc=1; }
		printf '  %-30s %s  %s; %s\n' "$b" "$(short "$b")" "$rel" "$based"
	done
	local stray missing
	stray="$(stray_on_next)"
	missing="$(missing_from_next)"
	local verdict="current"
	if [[ -n "$missing" ]]; then verdict="STALE: missing $(echo "$missing" | tr '\n' ' ')"; rc=1; fi
	if [[ "$stray" -gt 0 ]]; then verdict="$verdict; STRAY: $stray commit(s) on next belong on a branch"; rc=1; fi
	printf '  %-30s %s  %s\n' next "$(short next)" "$verdict"
	if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then echo "  working tree: DIRTY (tracked changes)"; else echo "  working tree: clean"; fi
	case "$current" in
		next|main) echo "  you are on $current: do not commit here, switch to the owning branch (see .fork/AGENTS.md)" ;;
		*) echo "  you are on $current" ;;
	esac
	return $rc
}

require_clean() {
	# Untracked files (such as .fork/ before it is excluded, or CLAUDE.local.md) do not block branch operations.
	if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
		echo "working tree has uncommitted changes to tracked files; commit or stash first" >&2
		exit 1
	fi
}

tag_tips() {
	local base_stamp suffix=0
	base_stamp="$(date -u +%Y%m%dT%H%M%SZ)"
	stamp="$base_stamp"
	while [[ -n "$(git tag -l "pre-sync/$stamp/*")" ]]; do
		suffix=$((suffix + 1))
		stamp="${base_stamp}-${suffix}"
	done
	for ref in "$@"; do
		git rev-parse -q --verify "refs/heads/$ref" >/dev/null || { echo "missing local branch $ref" >&2; exit 1; }
		git tag -m "state before sync $stamp" "pre-sync/$stamp/${ref//\//-}" "$ref"
	done
	echo "tagged current tips under pre-sync/$stamp/"
}

refuse_stray() {
	local stray
	stray="$(stray_on_next)"
	if [[ "$stray" -gt 0 ]]; then
		local excludes
		mapfile -t excludes < <(stray_excludes)
		echo "next has $stray commit(s) that are on no branch; cherry-pick them onto the owning branch, then re-run:" >&2
		git log --no-merges --format='  %h %s' next "${excludes[@]}" >&2
		exit 1
	fi
}

# Purely generated files that may be auto-regenerated when a rebase conflicts only on them.
is_generated_file() {
	case "$1" in
		package-lock.json | \
		packages/coding-agent/install-lock/package.json | \
		packages/coding-agent/install-lock/package-lock.json | \
		packages/coding-agent/schemas/*.schema.json | \
		packages/coding-agent/docs/models-configuration.md)
			return 0 ;;
		*)
			return 1 ;;
	esac
}

# Attempt to resolve a paused rebase in `work_dir` when EVERY conflicted file is purely generated.
# Returns 0 when resolved and staged (caller runs rebase --continue or --skip), 1 otherwise.
try_resolve_generated_conflicts() {
	local work_dir="$1"
	local unmerged=() f
	mapfile -t unmerged < <(git -C "$work_dir" diff --name-only --diff-filter=U)
	[[ ${#unmerged[@]} -gt 0 ]] || return 1

	local need_root_lock=0 need_install_lock=0 need_schemas=0 need_refs=0
	for f in "${unmerged[@]}"; do
		is_generated_file "$f" || return 1
		case "$f" in
			package-lock.json) need_root_lock=1 ;;
			packages/coding-agent/install-lock/package.json|packages/coding-agent/install-lock/package-lock.json) need_install_lock=1 ;;
			packages/coding-agent/schemas/*.schema.json) need_schemas=1 ;;
			packages/coding-agent/docs/models-configuration.md) need_refs=1 ;;
		esac
	done

	for f in "${unmerged[@]}"; do
		git -C "$work_dir" checkout --ours -- "$f" >/dev/null 2>&1 ||
			git -C "$work_dir" checkout --theirs -- "$f" >/dev/null 2>&1 || return 1
	done

	if [[ $need_root_lock -eq 1 ]]; then
		(cd "$work_dir" && npm install --package-lock-only --ignore-scripts >/dev/null 2>&1) || return 1
	fi
	if [[ $need_install_lock -eq 1 ]]; then
		[[ -f "$work_dir/scripts/generate-coding-agent-install-lock.mjs" ]] || return 1
		(cd "$work_dir" && node scripts/generate-coding-agent-install-lock.mjs >/dev/null 2>&1) || return 1
	fi
	if [[ $need_schemas -eq 1 || $need_refs -eq 1 ]]; then
		if [[ ! -d "$work_dir/node_modules" ]]; then
			(cd "$work_dir" && npm ci --ignore-scripts >/dev/null 2>&1) || return 1
		fi
		if [[ $need_schemas -eq 1 ]]; then
			(cd "$work_dir" && npm --prefix packages/coding-agent run generate:schemas >/dev/null 2>&1) || return 1
		fi
		if [[ $need_refs -eq 1 ]]; then
			(cd "$work_dir" && npm --prefix packages/coding-agent run generate:references >/dev/null 2>&1) || return 1
		fi
	fi

	# Stage the conflicted generated paths and verify any other modified tracked file is also generated.
	git -C "$work_dir" add -- "${unmerged[@]}"
	local extra=()
	mapfile -t extra < <(git -C "$work_dir" diff --name-only)
	for f in "${extra[@]+"${extra[@]}"}"; do
		is_generated_file "$f" || return 1
		git -C "$work_dir" add -- "$f"
	done
	[[ -z "$(git -C "$work_dir" diff --name-only --diff-filter=U)" ]] || return 1
	return 0
}

# Rebase the checked-out branch in `work_dir` onto `target`, auto-resolving pure generated conflicts.
# `probe_mode=1` disables GPG signing and hooks for fast read-only trials in a detached worktree.
rebase_with_auto_generated() {
	local work_dir="$1" target="$2" label="$3" probe_mode="${4:-0}"
	local git_opts=()
	if [[ $probe_mode -eq 1 ]]; then
		git_opts=(-c commit.gpgsign=false -c core.hooksPath=/dev/null)
	fi
	if git -C "$work_dir" "${git_opts[@]}" rebase -q "$target" >/dev/null 2>&1; then
		return 0
	fi
	local tries=0
	while [[ $tries -lt 20 ]]; do
		tries=$((tries + 1))
		local unmerged_list
		unmerged_list="$(git -C "$work_dir" diff --name-only --diff-filter=U | paste -sd ' ' -)"
		if ! try_resolve_generated_conflicts "$work_dir"; then
			return 1
		fi
		if [[ $probe_mode -eq 0 ]]; then
			echo "  $label: auto-resolved generated conflict in $unmerged_list"
		fi
		if git -C "$work_dir" diff --cached --quiet; then
			if git -C "$work_dir" "${git_opts[@]}" rebase --skip >/dev/null 2>&1; then
				return 0
			fi
		else
			if GIT_EDITOR=true git -C "$work_dir" "${git_opts[@]}" rebase --continue >/dev/null 2>&1; then
				return 0
			fi
		fi
	done
	return 1
}

# List any FORK-INVARIANT markers in `branch` for the given files (indented, empty if none).
list_fork_invariants() {
	local branch="$1" indent="$2"
	shift 2
	[[ $# -gt 0 ]] || return 0
	local hits
	hits="$(git grep -n 'FORK-INVARIANT' "$branch" -- "$@" 2>/dev/null || true)"
	[[ -n "$hits" ]] || return 0
	while IFS= read -r line; do
		[[ -n "$line" ]] || continue
		# Strip leading `<branch>:` prefix from `git grep` output.
		printf '%s! %s\n' "$indent" "${line#"$branch":}"
	done <<< "$hits"
}

# Format one conflict line naming the fork commit, conflicted files, and up to 5 offending upstream commits.
format_conflict_entry() {
	local branch="$1" base_rev="$2" target_rev="$3" work_dir="$4"
	local commit_desc cfiles=() up_commits="" inv_count=0
	commit_desc="$(git -C "$work_dir" log -1 --format='%h %s' REBASE_HEAD)"
	mapfile -t cfiles < <(git -C "$work_dir" diff --name-only --diff-filter=U)
	if [[ ${#cfiles[@]} -gt 0 ]]; then
		up_commits="$(git log --oneline -n 5 "$base_rev..$target_rev" -- "${cfiles[@]}" | paste -sd '; ' -)"
		inv_count="$(git grep -c 'FORK-INVARIANT' "$branch" -- "${cfiles[@]}" 2>/dev/null | awk -F: '{s+=$NF} END{print s+0}')"
	fi
	local suffix=""
	if [[ -n "$up_commits" ]]; then
		suffix=" (upstream: $up_commits)"
	fi
	if [[ "$inv_count" -gt 0 ]]; then
		suffix="${suffix} [has ${inv_count} FORK-INVARIANT marker(s)]"
	fi
	printf '%s: %s conflicts in %s%s' "$branch" "$commit_desc" "${cfiles[*]}" "$suffix"
}

ensure_probe_worktree() {
	if [[ -z "$probe_wt" ]]; then
		probe_wt="$(mktemp -d)"
		git worktree add --detach -q "$probe_wt" main
	fi
}

# Return 0 iff every listed branch rebases cleanly onto `target_rev` inside the detached probe worktree.
probe_all_branches_clean() {
	local target_rev="$1" b
	ensure_probe_worktree
	for b in "${branches[@]}"; do
		git -C "$probe_wt" checkout -q --detach "$b"
		if ! rebase_with_auto_generated "$probe_wt" "$target_rev" "$b" 1; then
			git -C "$probe_wt" rebase --abort >/dev/null 2>&1 || true
			return 1
		fi
	done
	return 0
}

# Collect all conflict descriptions for `target_rev` (relative to `base_rev`) in the detached probe worktree.
collect_probe_conflicts() {
	local base_rev="$1" target_rev="$2" b
	probe_conflicts=()
	ensure_probe_worktree
	for b in "${branches[@]}"; do
		git -C "$probe_wt" checkout -q --detach "$b"
		if ! rebase_with_auto_generated "$probe_wt" "$target_rev" "$b" 1; then
			probe_conflicts+=("$(format_conflict_entry "$b" "$base_rev" "$target_rev" "$probe_wt")")
			git -C "$probe_wt" rebase --abort >/dev/null 2>&1 || true
		fi
	done
}

# Binary-search `base_rev..target_rev` (first-parent) for the newest clean commit and first breaking commit.
# Sets `best_clean_rev` (empty if none) and `first_breaking_rev`.
find_last_clean_upstream() {
	local base_rev="$1" target_rev="$2"
	local candidates=()
	mapfile -t candidates < <(git rev-list --reverse --first-parent "$base_rev..$target_rev")
	best_clean_rev=""
	first_breaking_rev="$target_rev"
	[[ ${#candidates[@]} -gt 0 ]] || return 0

	local lo=0 hi=$((${#candidates[@]} - 1)) best=-1 mid
	while [[ $lo -le $hi ]]; do
		mid=$(( (lo + hi) / 2 ))
		if probe_all_branches_clean "${candidates[$mid]}"; then
			best=$mid
			lo=$((mid + 1))
		else
			hi=$((mid - 1))
		fi
	done
	if [[ $best -ge 0 ]]; then
		best_clean_rev="${candidates[$best]}"
	fi
	if [[ $((best + 1)) -lt ${#candidates[@]} ]]; then
		first_breaking_rev="${candidates[$((best + 1))]}"
	fi
}

# Caller must run refuse_stray first, before any rebase: after the branches move, the old next
# legitimately contains commits that are no longer on any branch tip.
rebuild_next() {
	git checkout -q -B next "${branches[0]}"
	for b in "${branches[@]:1}"; do
		if ! git merge --no-ff --no-edit -m "Merge branch '$b' into next" "$b" >/dev/null; then
			echo "merging $b into next conflicts in: $(git diff --name-only --diff-filter=U | paste -sd ' ')" >&2
			echo "two branches change the same lines; move the change to one owning branch" >&2
			git merge --abort
			exit 1
		fi
	done
	echo "next -> $(short next)"
}

# Rebase every branch onto main in file order. Without --hold-on-conflict the first conflict stops the
# script with the rebase in progress for a person to resolve. With it, the conflict is aborted and recorded
# in `conflicts`, and the remaining branches are still tried so one run reports every conflict.
rebase_branches() {
	local base_rev="$1" target_rev="$2"
	conflicts=()
	for b in "${branches[@]}"; do
		git checkout -q "$b"
		if rebase_with_auto_generated "$repo" main "$b" 0; then
			echo "  $b -> $(short "$b") ($(count main..HEAD) commits)"
			continue
		fi
		if [[ $hold -eq 0 ]]; then
			echo "rebase of $b onto main failed; resolve it, 'git rebase --continue', then re-run with --offline --resume" >&2
			exit 1
		fi
		conflicts+=("$(format_conflict_entry "$b" "$base_rev" "$target_rev" "$repo")")
		git rebase --abort
	done
}

# Put main and every branch back on the tips tagged before the sync.
restore_tips() {
	git checkout -q --detach
	for ref in main "${branches[@]}"; do
		git update-ref "refs/heads/$ref" "refs/tags/pre-sync/$stamp/${ref//\//-}^{commit}"
	done
}

# Tell the run's reader that upstream is held back and which owning branches must be rebased by hand.
report_hold() {
	local held_at="$1" blocked_at="$2" blocked_label="$3"
	shift 3
	local items=("$@")
	local line
	local blocked_desc="$blocked_label"
	if [[ "$blocked_label" != "$(short "$blocked_at")" ]]; then
		blocked_desc="$blocked_label ($(short "$blocked_at"))"
	fi
	echo "upstream held at main $(short "$held_at"): these branches do not rebase cleanly onto $blocked_desc:" >&2
	for line in "${items[@]}"; do echo "  $line" >&2; done
	echo "fix: on each branch, git fetch upstream && git rebase upstream/main, resolve, test, git push --force-with-lease origin <branch>" >&2
	[[ "${GITHUB_ACTIONS:-}" == "true" ]] || return 0
	for line in "${items[@]}"; do echo "::warning title=upstream held back::$line"; done
	if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
		{
			echo "### Upstream held at main $(short "$held_at")"
			echo "Blocked at \`$blocked_label\` ($(git log -1 --format='%h %s' "$blocked_at"))."
			for line in "${items[@]}"; do echo "- $line"; done
			echo
			echo "Fix: run \`.fork/sync.sh --triage\`, rebase each listed branch onto \`upstream/main\`, resolve, test, then \`.fork/sync.sh --ship\` (or \`git push --force-with-lease origin <branch>\` + \`gh workflow run fork-sync.yml --repo JangMan-J/pi\`)."
		} >> "$GITHUB_STEP_SUMMARY"
	fi
}

# Install dependencies and hydrate model data when the rebuilt next changed them since `prev`.
prepare_for_check() {
	local prev="$1" hydrate_mode="${2:-live}"
	if [[ ! -d node_modules ]] || [[ -n "$(git diff --name-only "$prev" next -- package.json package-lock.json 'packages/*/package.json' 'apps/*/package.json')" ]]; then
		npm ci --ignore-scripts
	fi
	# Live sources first (with local cache fallback outside CI); --rebuild-only uses --cached locally.
	if [[ "$hydrate_mode" == "cached" && "${GITHUB_ACTIONS:-}" != "true" ]]; then
		node "$here/hydrate-models.mjs" --cached
	else
		node "$here/hydrate-models.mjs"
	fi
}

triage() {
	for ref in main "${branches[@]}"; do
		git rev-parse -q --verify "refs/heads/$ref" >/dev/null || { echo "missing local branch $ref; run .fork/sync.sh --align first" >&2; exit 1; }
	done
	if [[ $fetch -eq 1 ]]; then
		git fetch -q --prune upstream
	fi
	git rev-parse -q --verify "$upstream_rev^{commit}" >/dev/null || { echo "cannot resolve $upstream_rev" >&2; exit 1; }
	local behind
	behind="$(count "main..$upstream_rev")"
	echo "fork triage: main $(short main) -> $upstream_rev ($(short "$upstream_rev"), $behind upstream commit(s))"
	if [[ "$behind" -eq 0 ]]; then
		echo "main is already at $upstream_rev; nothing to triage"
		return 0
	fi
	local upstream_files
	upstream_files="$(git diff --name-only "main..$upstream_rev" | sort)"
	ensure_probe_worktree
	local rc=0 b n_commits branch_files overlap any_overlap=0
	for b in "${branches[@]}"; do
		n_commits="$(count "main..$b")"
		git -C "$probe_wt" checkout -q --detach "$b"
		if rebase_with_auto_generated "$probe_wt" "$upstream_rev" "$b" 1; then
			printf '  OK       %-28s (%2s commits)\n' "$b" "$n_commits"
		else
			rc=1
			local detail
			detail="$(format_conflict_entry "$b" main "$upstream_rev" "$probe_wt")"
			git -C "$probe_wt" rebase --abort >/dev/null 2>&1 || true
			printf '  CONFLICT %-28s (%2s commits)  %s\n' "$b" "$n_commits" "$detail"
		fi
		branch_files="$(git diff --name-only "main..$b" | sort)"
		overlap="$(comm -12 <(printf '%s\n' "$upstream_files") <(printf '%s\n' "$branch_files") || true)"
		if [[ -n "$overlap" ]]; then
			any_overlap=1
			echo "           overlapping files touched by both $b and upstream:"
			while IFS= read -r file; do
				[[ -n "$file" ]] || continue
				local ups
				ups="$(git log --oneline -n 3 "main..$upstream_rev" -- "$file" | paste -sd '; ' -)"
				printf '             - %s  (%s)\n' "$file" "$ups"
				list_fork_invariants "$b" "               " "$file"
			done <<< "$overlap"
		fi
	done
	if [[ $any_overlap -eq 1 ]]; then
		echo "note: FORK-INVARIANT began 2026-12-02 (upstream a2195fa3a); unmarked overlapping files may still hold legacy fork invariants, so absence of FORK-INVARIANT does not mean an override is safe to drop."
	fi
	return $rc
}

ship_branches() {
	if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
		echo "Refused: --ship is for local machines; GitHub Actions uses --push." >&2
		exit 2
	fi
	require_clean
	git fetch -q --prune origin
	local feat_moved=() tooling_moved=0 b
	for b in "${branches[@]}"; do
		git rev-parse -q --verify "refs/heads/$b" >/dev/null || continue
		if ! git rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null ||
			[[ "$(git rev-parse "$b")" != "$(git rev-parse "origin/$b")" ]]; then
			if [[ "$b" == "fork/tooling" ]]; then
				tooling_moved=1
			else
				feat_moved+=("$b")
			fi
		fi
	done
	if [[ ${#feat_moved[@]} -eq 0 && $tooling_moved -eq 0 ]]; then
		echo "no owning branch differs from origin; nothing to push"
		return 0
	fi
	if [[ ${#feat_moved[@]} -gt 0 ]]; then
		echo "pushing owning branches: ${feat_moved[*]}"
		git push --force-with-lease origin "${feat_moved[@]}"
	fi
	local prev_run_id=""
	prev_run_id="$(gh run list --repo JangMan-J/pi --workflow fork-sync.yml --limit 1 --json databaseId --jq '.[0].databaseId // ""' 2>/dev/null || true)"
	if [[ $tooling_moved -eq 1 ]]; then
		echo "pushing fork/tooling (starts fork-sync.yml automatically)"
		git push --force-with-lease origin fork/tooling
	else
		echo "dispatching fork-sync.yml"
		gh workflow run fork-sync.yml --repo JangMan-J/pi
	fi
	if [[ $watch_run -eq 0 ]]; then
		echo "dispatched; watch with: gh run watch --repo JangMan-J/pi"
		return 0
	fi
	local run_id="" attempt
	for attempt in $(seq 1 15); do
		sleep 2
		run_id="$(gh run list --repo JangMan-J/pi --workflow fork-sync.yml --limit 1 --json databaseId --jq '.[0].databaseId // ""' 2>/dev/null || true)"
		if [[ -n "$run_id" && "$run_id" != "$prev_run_id" ]]; then
			break
		fi
	done
	if [[ -z "$run_id" || "$run_id" == "$prev_run_id" ]]; then
		echo "could not find the new fork-sync.yml run; check with: gh run list --repo JangMan-J/pi --workflow fork-sync.yml" >&2
		exit 1
	fi
	echo "watching fork-sync.yml run $run_id"
	gh run watch "$run_id" --repo JangMan-J/pi --exit-status
	align_refs
}

align_refs() {
	local rc=0 ref local_sha wt
	git fetch -q --prune origin
	git remote get-url upstream >/dev/null 2>&1 && { git fetch -q --prune upstream || true; }
	git fetch -q origin '+refs/tags/*:refs/tags/*' 2>/dev/null || true
	for ref in main "${branches[@]}" next; do
		if ! git rev-parse -q --verify "refs/remotes/origin/$ref" >/dev/null; then
			echo "  $ref: no origin/$ref, skipped"; continue
		fi
		if ! git rev-parse -q --verify "refs/heads/$ref" >/dev/null; then
			git branch -q --track "$ref" "origin/$ref"; echo "  $ref: created at $(short "origin/$ref")"; continue
		fi
		local_sha="$(git rev-parse "$ref")"
		if [[ "$local_sha" == "$(git rev-parse "origin/$ref")" ]]; then echo "  $ref: already at origin"; continue; fi
		# Safe only when nothing would be lost: every non-merge commit of the local tip is on an origin
		# branch or tag. Merges carry no work of their own; an older next made only of merges qualifies.
		if [[ -n "$(git rev-list --no-merges "$local_sha" --not --remotes=origin --tags)" ]]; then
			echo "  $ref: local $(short "$ref") has commits on no origin branch or tag; push or tag them first, skipped" >&2
			rc=1; continue
		fi
		wt="$(git worktree list --porcelain | awk -v b="refs/heads/$ref" '$1=="worktree"{w=$2} $1=="branch"&&$2==b{print w}')"
		if [[ -n "$wt" && "$wt" != "$repo" ]]; then
			if [[ -n "$(git -C "$wt" status --porcelain --untracked-files=no)" ]]; then echo "  $ref: checked out with changes at $wt, skipped" >&2; rc=1; continue; fi
			git -C "$wt" reset -q --hard "origin/$ref"
		elif [[ "$wt" == "$repo" ]]; then
			git reset -q --hard "origin/$ref"
		else
			git branch -q -f "$ref" "origin/$ref"
		fi
		echo "  $ref: $(short "$local_sha") -> $(short "origin/$ref")"
	done
	return $rc
}

# Push every ref this run moved, all or none, each only if origin still has the tip the run started from
# (an owner's push during the run is never overwritten), plus the pre-sync tags of the moved refs.
push_all() {
	local ref tag from moved=() leases=()
	for ref in main next "${branches[@]}"; do
		tag="pre-sync/${stamp:-none}/${ref//\//-}"
		git rev-parse -q --verify "refs/tags/$tag" >/dev/null || continue
		from="$(git rev-parse "$tag^{commit}")"
		if [[ "$from" == "$(git rev-parse "$ref")" ]]; then git tag -d "$tag" >/dev/null; continue; fi
		moved+=("$ref")
		leases+=("--force-with-lease=$ref:$from")
	done
	if [[ ${#moved[@]} -eq 0 ]]; then echo "nothing moved; nothing to push"; return 0; fi
	git push --atomic "${leases[@]}" origin "${moved[@]}"
	git push origin "refs/tags/pre-sync/$stamp/*"
	echo "pushed ${moved[*]} and their pre-sync/$stamp tags"
}

case "$mode" in
	status)
		status
		;;
	align)
		require_clean
		align_refs
		;;
	triage)
		triage
		;;
	ship)
		ship_branches
		;;
	rebuild)
		require_clean
		for ref in main "${branches[@]}"; do
			git rev-parse -q --verify "refs/heads/$ref" >/dev/null || { echo "missing local branch $ref; run .fork/sync.sh --align first" >&2; exit 1; }
		done
		if [[ -z "$(missing_from_next)" && "$(stray_on_next)" -eq 0 ]]; then
			echo "next $(short next) already contains every branch tip; nothing to rebuild"
		else
			[[ $resume -eq 1 ]] || refuse_stray
			tag_tips next
			prev_next="$(git rev-parse next)"
			rebuild_next
			[[ $check -eq 0 ]] || prepare_for_check "$prev_next" cached
		fi
		[[ $check -eq 0 ]] || "$repo/.fork/check.sh" focused
		[[ $push -eq 0 ]] || push_all
		;;
	full)
		require_clean
		for ref in main "${branches[@]}" next; do
			git rev-parse -q --verify "refs/heads/$ref" >/dev/null || { echo "missing local branch $ref; run .fork/sync.sh --align first" >&2; exit 1; }
		done
		if [[ $fetch -eq 1 ]]; then
			git fetch --prune upstream
			git fetch --prune origin
		fi
		if [[ "$(git rev-parse main)" == "$(git rev-parse "$upstream_rev^{commit}")" && -z "$(missing_from_next)" && "$(stray_on_next)" -eq 0 ]]; then
			echo "main is already at $upstream_rev ($(short main)) and next $(short next) is current; nothing to do"
			exit 0
		fi
		[[ $resume -eq 1 ]] || refuse_stray
		prev_main="$(git rev-parse main)"
		tag_tips main next "${branches[@]}"
		git checkout -q main
		git merge --ff-only "$upstream_rev"
		echo "main -> $(short main)"
		rebase_branches "$prev_main" "$upstream_rev"
		held_after_advance=0
		held_conflicts=()
		held_blocked_rev="$upstream_rev"
		if [[ ${#conflicts[@]} -gt 0 ]]; then
			restore_tips
			if [[ $advance_clean -eq 1 ]]; then
				find_last_clean_upstream "$prev_main" "$upstream_rev"
				if [[ -n "$best_clean_rev" ]]; then
					collect_probe_conflicts "$best_clean_rev" "$first_breaking_rev"
					if [[ ${#probe_conflicts[@]} -gt 0 ]]; then
						held_conflicts=("${probe_conflicts[@]}")
						held_blocked_rev="$first_breaking_rev"
					else
						held_conflicts=("${conflicts[@]}")
						held_blocked_rev="$upstream_rev"
					fi
					echo "advancing to last clean upstream commit $(short "$best_clean_rev") (first conflict at $(short "$held_blocked_rev"))"
					git checkout -q main
					git merge --ff-only "$best_clean_rev"
					echo "main -> $(short main)"
					rebase_branches "$prev_main" "$best_clean_rev"
					if [[ ${#conflicts[@]} -gt 0 ]]; then
						restore_tips
						report_hold "$prev_main" "$upstream_rev" "$upstream_rev" "${conflicts[@]}"
						exit 1
					fi
					held_after_advance=1
				else
					collect_probe_conflicts "$prev_main" "$first_breaking_rev"
					if [[ ${#probe_conflicts[@]} -gt 0 ]]; then
						report_hold "$prev_main" "$first_breaking_rev" "$(short "$first_breaking_rev")" "${probe_conflicts[@]}"
					else
						report_hold "$prev_main" "$upstream_rev" "$upstream_rev" "${conflicts[@]}"
					fi
					exit 1
				fi
			else
				report_hold "$prev_main" "$upstream_rev" "$upstream_rev" "${conflicts[@]}"
				exit 1
			fi
		fi
		# An unchanged main and current next need no rebuild; the existing release stands.
		if [[ -z "$(missing_from_next)" && "$(stray_on_next)" -eq 0 ]]; then
			git checkout -q next
			echo "next $(short next) already contains every branch tip; nothing to rebuild"
		else
			rebuild_next
			if [[ $check -ne 0 ]]; then
				prepare_for_check "refs/tags/pre-sync/$stamp/next^{commit}" live
				if [[ $push -ne 0 ]]; then
					# Match upstream CI order: build workspace packages before npm run check so dist/ exists.
					npm run build:offline
					npm run check
					git diff --exit-code || { echo "npm run check changed files; fix them on their owning branch" >&2; exit 1; }
				fi
				"$repo/.fork/check.sh" focused
			fi
		fi
		[[ $push -eq 0 ]] || push_all
		if [[ $held_after_advance -eq 1 ]]; then
			report_hold "$(git rev-parse main)" "$held_blocked_rev" "$(short "$held_blocked_rev")" "${held_conflicts[@]}"
			exit 3
		fi
		;;
esac

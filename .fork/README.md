# Fork tooling for JangMan-J/pi

This directory lives on the `fork/tooling` branch and is merged into `next`, the repository's default
branch, like every other fork branch. It keeps `next` in sync with `earendil-works/pi`, checks it, and
publishes each checked `next` commit as a release that machines install without building.

## Install pi from the fork

```sh
curl -fsSLO https://raw.githubusercontent.com/JangMan-J/pi/next/.fork/install-next.sh
chmod +x install-next.sh
./install-next.sh
```

`install-next.sh` downloads the latest `next-<commit>` release, verifies its SHA-256, unpacks it into
`~/.local/share/pi-fork/releases/<tag>/`, and switches the `current` link to it; `~/.local/bin/pi` links
through `current`, so the switch is one step and running sessions keep their files. It needs curl, tar,
sha256sum and Node 22.19 or newer, and no checkout. `--rollback` switches back to the previous release,
`--tag next-<commit>` installs a given release, `--reinstall` downloads again. `PI_INSTALL_ROOT`,
`PI_REPO` and `PI_BIN_DIR` override the defaults. A release is about 24 MB to download and 150 MB
installed, the same layout as pi's own installer.

## Release workflow

`.github/workflows/fork-sync.yml` runs daily, on every push to `fork/tooling`, and on demand (Actions tab, "Sync fork and release next", Run workflow; untick "push" for a
dry run). It is the only pusher of `next` and `main`: people and agents push only their owning branch (or run `.fork/sync.sh --ship`). GitHub runs push workflows only from the pushed branch, so a push to `feat/**` or `fix/**` does not start it; run `gh workflow run fork-sync.yml --repo JangMan-J/pi` afterwards. Each run executes `sync.sh --hold-on-conflict --advance-clean --push`: fast-forward `main` from upstream, rebase every branch (auto-regenerating pure generated-file conflicts in lockfiles, schemas, and `models-configuration.md`), rebuild `next`, build workspace packages before `npm run check` (matching upstream CI), run `.fork/check.sh focused`, and push. If a branch conflicts with the newest `upstream/main`, `sync.sh` binary-searches `main..upstream/main`: if intermediate upstream commits are clean, it advances `main` and `next` to the last clean commit, checks, pushes, and publishes that release, then fails the final strict `--status` check with warnings naming the exact first breaking upstream commit so the hold is visible without freezing `main` for days; if the very next upstream commit conflicts, it restores every pre-sync ref, names all conflicting branches and offending upstream commits, and fails before pushing or releasing. Commits and tags are signed by the `fork-sync bot` key (repo secret
`FORK_SYNC_GPG_KEY`). The five newest releases are kept.

## Develop the fork

```sh
curl -fsSLO https://raw.githubusercontent.com/JangMan-J/pi/next/.fork/install-tests.sh
chmod +x install-tests.sh
./install-tests.sh
```

`install-tests.sh` sets up a development checkout: it clones `~/Projects/pi` if missing (`PI_DIR` overrides),
installs dependencies and the pre-commit hook, builds, builds the pi-env daemon, aligns the branches with
origin, writes agent pointers, and runs `check.sh focused` (`--all` for the full suite, `--no-run` for setup
only). It also converts an older checkout that mounted the retired `fork-sync` branch at `.fork/`. It does
not install `pi`. `AGENTS.md` here is the procedure for changing the fork: branch ownership, the order of
operations, and recovery.

## Files

- `AGENTS.md`: the fork workflow for agents and people.
- `branches`: the branches merged into `next`, in merge order.
- `sync.sh`: `--status` reports main, every branch and next (`--status-release` allows `main` to sit at an earlier upstream ancestor); `--align` resets them to origin when safe; `--triage` gives a read-only conflict, semantic-overlap, and `FORK-INVARIANT` report against `upstream/main`; `--rebuild-only` regenerates `next` from the current tips; `--ship` pushes changed owning branches, triggers/watches `fork-sync.yml`, and aligns locally; full mode tags tips, fast-forwards `main`, rebases every branch (auto-regenerating pure generated-file conflicts), rebuilds `next`, builds before checking in CI, and optionally pushes with `--force-with-lease` (`--push` is refused outside GitHub Actions). `--hold-on-conflict --advance-clean` advances to the last clean upstream commit when a newer commit conflicts and exits 3 after pushing so the workflow releases it before flagging the hold.
- `hydrate-models.mjs`: hydrates model data from live sources, backfilling only `tsc`-referenced retired entries from upstream's `nix/model-catalog.json` pin when live sources move ahead of upstream tests; caches verified data in `.git/fork-model-data-cache/` for `--cached` local rebuilds and non-CI fallback (`--strict` in GitHub Actions).
- `install-hooks.sh`: installs `.fork/pre-commit` (lockfile check + `npm run check`, skipping dead `apps/p2`) and
  `.fork/pre-push` (refuses pushes of `next` and `main` outside GitHub Actions) into the common git hooks
  directory and unsets `core.hooksPath`.
- `pre-commit` / `pre-push`: fork git hooks installed by `install-hooks.sh`.
- `check.sh`: `focused` runs the tests the fork owns; `all` runs `npm run check` and `./test.sh`.
- `pack-release.sh`: packs a built checkout into `pi-next.tar.gz` for a release.
- `install-next.sh`: installs releases; `install-tests.sh`: sets up a development checkout.

## Rules

- Never commit directly to `next`; it is regenerated by `sync.sh`.
- Each fix lives on its owning branch (see `AGENTS.md`); `next` is only merges.
- Pre-sync tags are signed and pushed, so any previous state is recoverable from GitHub.

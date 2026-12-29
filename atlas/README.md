# ollama-intern-mcp: how it works

Mapped at 2026-12-29 from commit 3f49d24 by Atlas 1.28.0.

## What this is

11 parts, mostly TypeScript (206 files), JavaScript (10), Astro (3), CSS (2) and Python (2). Work enters through 9 doors; CI and Doc Drift each reach 4 parts, and CI is followed because it comes first by name. It publishes to npm and a container image. It deploys a site to GitHub Pages. People run ollama-intern-mcp. People import ollama-intern-mcp.

## What changed since 2026-12-13 (74265d0)

- CI now also runs tests/site-a11y.test.ts and tests/stitch-security-perf.test.ts.
- Doc Drift now also runs tests/site-a11y.test.ts and tests/stitch-security-perf.test.ts.
- Release now also runs tests/site-a11y.test.ts and tests/stitch-security-perf.test.ts.
- site/ is now also read by tests/site-a11y.test.ts.
- site/astro.config.mjs is now read by tests/site-a11y.test.ts.
- site/package.json is now read by tests/site-a11y.test.ts.
- And 5 more new writers and readers of places.
- 5 files added and 23 changed content, across 4 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 19 paths; or by hand. Runs scripts/gen-tool-docs.mjs, scripts/sync-doc-versions.mjs, src/index.ts and 104 more; builds src/; packs hermes.config.example.yaml, package-lock.json, package.json and 1 more into an image. When run by hand with run_generate true, it also runs scripts/cloud-smoke-generate.mjs.
2. **Doc Drift.** On a pull request touching 12 paths; on a push to main touching 12 paths; or by hand. Runs scripts/sync-doc-versions.mjs, tests/cli.test.ts, tests/cloudCheck.test.ts and 102 more; checks HANDOFF.md, README.md and SHIP_GATE.md.
3. **Release.** When a tag matching `v*.*.*` is pushed; or by hand. Runs src/index.ts, tests/cli.test.ts, tests/cloudCheck.test.ts and 102 more; builds src/; packs hermes.config.example.yaml, package-lock.json, package.json and 1 more into an image.
4. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
5. **CodeQL.** On a pull request to main; on a push to main except when only **/*.md or LICENSE change; on a schedule (`0 9 * * 0`), Sunday at 09:00 UTC; or by hand. Runs no file this map can see.
6. **Dependency Review.** On a pull request to main; or by hand. Runs no file this map can see.
7. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`47 13 * * 0`), Sunday at 13:47 UTC; or by hand. Runs no file this map can see.
8. **ollama-intern-mcp** (a command people run, from package.json). Runs src/index.ts.
9. **ollama-intern-mcp** (the package people import, from package.json). Loads src/index.ts.

## What happens through CI

1. The workflow runs scripts/gen-tool-docs.mjs and scripts/sync-doc-versions.mjs in scripts, src/index.ts in src, and 104 files in tests; it builds src/ in src; it packs 4 files in the repository root into an image.
   1. Inside src/index.ts, `main` does, in order: `loadProfile`, `loadCloudConfig`, `loadColabConfig`, `detectEnvOverrides`, `ollama.ts` (3 steps), `timestamp` and `runPrewarm`.
   2. **`runPrewarm`** runs, in order: `resolveTier`, `resolveNumCtx` and `timestamp`.
2. When run by hand with run_generate true, it also runs scripts/cloud-smoke-generate.mjs.
3. It writes to site/src/content/docs/handbook/tools.md.
4. It uploads coverage to Codecov.

## Who reads the results

- **site/src/content/docs/handbook/tools.md** is read by scripts/sync-doc-versions.mjs and site/astro.config.mjs.

## The other doors

**Doc Drift** runs scripts/sync-doc-versions.mjs, tests/cli.test.ts, tests/cloudCheck.test.ts and 102 more, checks HANDOFF.md, README.md and SHIP_GATE.md, and reaches src.

**Release** runs src/index.ts, tests/cli.test.ts, tests/cloudCheck.test.ts and 102 more, builds src/, packs hermes.config.example.yaml, package-lock.json, package.json and 1 more into an image, creates a GitHub release on a tag push, and publishes to npm and a container image (on a run by hand, only with dry_run false).

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**CodeQL** runs no file this map can see and scans code with CodeQL.

**Dependency Review** runs no file this map can see and reviews dependency changes.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**ollama-intern-mcp** (a command people run, from package.json) runs src/index.ts.

**ollama-intern-mcp** (the package people import, from package.json) loads src/index.ts.

## What breaks what

- **src** is imported by 2 parts (scripts, smoke), and by 1 more only from tests; it sits on the path of 5 doors.
- **tests** is run as a child process by 1 part (scripts) and sits on the path of 3 doors.
- **the repository root** is imported by no other part and sits on the path of 3 doors.
- **scripts** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

- **src/tools/packs/changePack.ts** and **src/tools/packs/repoPack.ts** changed together in 5 of 5 commits, inside the src part.
- **src/tools/codeReview.ts** and **src/tools/packs/changePack.ts** changed together in 4 of 7 commits, inside the src part.
- **src/tools/codeReview.ts** and **src/tools/packs/repoPack.ts** changed together in 4 of 7 commits, inside the src part.

1 file changed together with its own test, as expected.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 1 source file reaches 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **bench** is imported by no test.
- **examples** is imported by no test.

scripts is touched by tests only through a spawn: a test runs its files as a child process.

## Written but never read

Every written place has a reader.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

- **site/src/content/docs/handbook/tools.md** has a block written by scripts/gen-tool-docs.mjs.

## Hand-authored

People write .github/, docs/, evals/ and the repository root; 6 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/index.ts → src/profiles.ts → src/tiers.ts

Read those in order to follow one pull request end to end.

Beside the path, src/index.ts also calls src/colab.ts, src/ollama.ts, src/observability.ts and src/prewarm.ts.

## What this map cannot see

- 1 import could not be resolved: `scripts/gen-tool-docs.mjs` imports a path built at run time.
- 6 writes and 10 reads use paths built at run time and are not named here.
- 1 write goes to places this repository does not track, so it is not listed as generated.
- 9 writes and 17 reads go to the home directory (.claude/ and .ollama-intern/) or a path their caller passes, not to this repository.
- 5 writes and 15 reads go to a path their caller passes, not to this repository.
- 1 write and 12 reads go to the directory the command is run in, not to this repository.
- 1 read goes to the home directory, not to this repository.
- 1 write goes to a temporary directory, not to this repository.
- 2 commands are built at run time and not followed, 1 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.

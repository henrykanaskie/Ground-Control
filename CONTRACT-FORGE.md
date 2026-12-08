# Ground Control Forge - Artifact Generation Contract

Ground Control can already *find* a project's onboarding document. Forge **creates** one:
a single-file, self-contained HTML artifact (a genuine resource, not a markdown
dump) grounded in what the repository actually contains.

Read `CONTRACT.md` first; this extends it. All its hard rules still apply
(Node stdlib only, vanilla browser JS, no npm, no CDN, no build step).

---

## 0. How generation works

The user has no `ANTHROPIC_API_KEY`, but the authenticated **`claude` CLI**
(v2.1.235) is on PATH. Generation shells out to it in headless mode, so it uses
the user's existing auth and adds no dependency. It is spawned with read-only
tool access scoped to the project, so the artifact can be verified against real
code rather than hallucinated from a summary.

Generation has two axes: **tier** (how the document is produced) and **kind**
(which document it is). They are orthogonal, with exactly one exception, stated
below.

Two tiers, and **for the onboarding kind the deterministic tier always exists**:

| Tier | Needs | Produces |
|---|---|---|
| `template` | nothing | A real artifact built purely from repo facts: composition, commit timeline, doc index, entry points, file map, stats. Always available, works offline. |
| `authored` | `claude` on PATH | The full thing: a written explanation of what the project is, how it works, where to start, and what will bite you, with the deterministic visuals embedded. |

(`CONTRACT-LOCAL.md` adds a third tier, `local`, on the same axis.)

Four kinds:

| Kind | Tiers | Produces |
|---|---|---|
| `onboarding` (default) | any tier | The document above: what this project is, how to run it, where to start, what will bite you. For a developer who has to **operate** the codebase. |
| `design` | `authored` only | A design-rationale document: why the codebase is built the way it is, the decisions, the forces behind them, the alternatives rejected, what each one costs. For a developer who wants to **learn** from the codebase. |
| `code` | `authored` only | A code breakdown: the syntax, idioms, libraries and services this project actually uses. For a developer who wants to **read** this code fluently and write code that fits in. Saves as `CODE.html`. |
| `system` | `authored` only | A system design case study: the system map (every running component, store and external party, every arrow labelled with mechanism and payload), one request traced end to end, the system-design concepts it exercises, every technology and design choice with its alternatives and what each would mean here, what breaks first under growing load, how each seam fails, and redesign exercises. For a developer who wants to **learn system design** from a real system. Saves as `SYSTEM.html`. §7d. |

**Hard rule: every kind except `onboarding` requires the `authored` tier.**
This is a deliberate exception to the guarantee stated above.
`POST /api/forge/generate` with `kind:"design"` or `kind:"code"` and either
`tier:"template"` or `tier:"local"` returns `400`. The reason is one principle,
and it applies twice:

- The `template` tier involves no model at all, and rationale cannot be derived
  from repository facts: no amount of file-walking tells you *why* a timeout is
  800ms.
- The `local` tier (`CONTRACT-LOCAL.md`) generates from the brief alone with no
  repository tool access, and emits a fixed onboarding-shaped JSON schema
  (`one_paragraph`, `core_idea`, `how_it_works`, `current_state`, `gotchas`,
  `unknowns`, `start_here`) that `lib/artifact-template.js` renders. It is the
  wrong shape and it is blind.

Both fail the same requirement: **a rationale document must be able to check its
claims against the actual code**, because its defining failure mode is inventing
a plausible motive, and an invented motive is unfalsifiable (§7b). Only the
`authored` tier has read-only `Read`/`Glob`/`Grep` access to the repository, so
only it can meet that bar.

If `claude` is missing or generation fails, the **onboarding** kind falls back to
`template` and says so plainly. The **design** kind has **no fallback tier of any
kind**: it cannot run at all, and it fails honestly rather than substituting a
document it did not promise. Neither kind ever reports success for a failed
generation.

---

## 0b. Billing - this runs on the user's Claude subscription

Verified on this machine: `ANTHROPIC_API_KEY` is **unset**, the `claude` CLI is
authenticated via its OAuth account, and the rate-limit tier is
`default_claude_max_5x`: a **Claude Max subscription**. Headless `claude -p`
therefore draws on that subscription. There is no metered API key anywhere in
this feature, and none must be introduced.

Requirements that follow:

1. **Never require, prompt for, read, or set `ANTHROPIC_API_KEY`.**
2. **Actively strip it from the child environment.** Build the subprocess env as
   a copy of `process.env` with `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and
   `ANTHROPIC_BASE_URL` **deleted**. A key set in the parent shell would shadow
   the OAuth profile and silently move generation onto metered billing: that is
   exactly the failure this deletion prevents. Comment it as such.
3. **Never pass `--bare`**: it forces API-key auth and would break generation
   outright for this user.
4. **Do not present `total_cost_usd` as money charged.** The CLI reports a
   list-price equivalent; on a subscription nothing is billed per run. Surface it
   as usage, worded plainly, e.g. *"~$0.42 of list-price usage; counts toward
   your Claude subscription, not billed separately."* Never render it as a charge,
   an invoice, or a running total of money spent.
5. **Handle subscription limits as a first-class outcome.** If the CLI exits with
   a usage/rate-limit condition (non-zero exit, or a `result` event with
   `is_error` and a message mentioning limit/quota/usage), the job fails with a
   clear, non-alarming message: *"Claude usage limit reached; this resets on a
   rolling window. The data-only artifact is still available."*, and the UI
   offers the `template` tier. Do not retry automatically in a loop.

---

## 1. File ownership

| Owner | Files |
|---|---|
| Agent D (generation backend) | `lib/brief.js`, `lib/generate.js`, `lib/jobs.js`, plus the Forge routes inside `server.js` |
| Agent E (generation UI) | Forge additions to `public/js/app.js`, `public/css/app.css`, `public/index.html` |
| Agent F (art direction) | `lib/house-style.js`, `lib/artifact-template.js`, `lib/artifact-parts.js` |

Nobody else edits `lib/scan.js`, `lib/git.js`, `lib/docs.js`, `lib/util.js`,
`public/js/markdown.js`, `public/css/doc.css`, `README.md`, or either CONTRACT.
Agents D and E both touch `server.js` / `app.js` only in their own areas:
**append new code, never restructure existing code.**

---

## 2. Safety rules (non-negotiable)

Ground Control has been read-only until now. Forge changes that, so:

1. **Generation never writes into the user's project.** Output goes to a staging
   directory: `<ground-control>/.forge/<projectId>/<jobId>.html`.
2. **Saving into a project is a separate, explicit user action** (`POST …/save`),
   and the UI must confirm before calling it.
3. **Never overwrite silently.** If the destination exists, `save` returns
   `409` with the existing file's size and mtime unless `overwrite: true` was
   passed. The UI must surface that and require a second confirmation.
4. **Destination is validated** with the same three gates as `/api/doc`
   (syntactic, post-`path.resolve`, post-`fs.realpath`) and must land inside the
   project. Only `.html` destinations are allowed. Reject anything else with 403.
5. **The subprocess gets read-only tools.** Allow `Read`, `Glob`, `Grep` only,
   never `Write`, `Edit`, or `Bash`. The artifact HTML comes back over stdout;
   Ground Control writes the file, not the model.
6. **Nothing is deleted, ever.** Staging files are pruned only by age
   (7 days) and only from `.forge/`.
7. `.forge/` goes in `.gitignore`.

---

## 3. The repo brief - `lib/brief.js` (Agent D)

```js
export async function buildBrief(project, opts) -> Brief   // opts.kind: "onboarding" (default) | "design"
export function briefToMarkdown(brief) -> string           // compact; <= ~40KB onboarding, <= ~90KB design
```

`project` is the `ProjectSummary` from `lib/scan.js` (plus `path`). The brief is
gathered deterministically (no model involved) and must include:

- **Identity**: name, path, status, last activity, git remote/branch.
- **Composition**: language byte breakdown, file/dir counts, size.
- **Manifests, parsed**: `package.json` (name, description, scripts, deps,
  bin, type), `pyproject.toml` / `requirements.txt`, `Package.swift`,
  `Cargo.toml`, `go.mod`, `Gemfile`, `*.xcodeproj`, `Makefile` targets,
  `Dockerfile`. Parse what's cheap; fall back to raw head otherwise.
- **How to run it**: every runnable command found: npm scripts, Makefile
  targets, `if __name__ == "__main__"` entry files, `main.swift`, `bin/*`.
- **Entry points**: the most likely "start reading here" files, ranked
  (manifest `main`/`bin`, `index.*`, `main.*`, `app.*`, `cli.*`, `server.*`,
  largest source file in the shallowest source dir).
- **Structure**: directory tree to depth 3, with a per-directory file count and
  dominant extension, so the shape is legible without listing 19,681 files.
- **Existing prose**: full text of the featured doc plus `README`/`CLAUDE.md`
  (each capped at 24KB, noted when truncated). This is the single most valuable
  input: the author must build on what the user already wrote, not ignore it.
- **History**: commit count, first/last commit dates, up to 40 recent subjects,
  the 90-day activity array, and top-5 most-changed files (`git log --name-only`,
  bounded).
- **Signals**: TODO/FIXME count with up to 15 samples (`file:line - text`),
  test layout, dirty files, config/env files present (names only: **never read
  `.env`, `creds*`, `*secret*`, `*key*`, `*.pem`; list the filename and stop**).
- **Coverage map** (`coverageMap`, every kind): the parts of the project the
  document must address. See §3d.

### 3b. The `design` block (`opts.kind === "design"`)

When `opts.kind` is `"design"` the Brief gains a `design` block. It gathers the
repository's **own recorded reasoning**: every entry is something a human in
this repository actually wrote. Nothing in it is inferred, and no model is
involved in producing it.

- **`rationale[]`**: explanatory comment blocks, each paired with the
  declaration it sits above: `{path, line, text, subject}`, where `subject` is
  that declaration. Harvested **inside the existing text scan**, so it costs no
  extra I/O.
- **`constants[]`**: named SCREAMING_SNAKE constants with literal values:
  `{path, line, name, value, documented}`. `documented` records whether a comment
  explains the value. **Undocumented constants are reported as a finding**: a
  magic number nobody explained is a decision whose reason was lost, and that is
  exactly what the design document exists to surface.
- **`designDocs[]`**: ADR / RFC / CONTRACT / DESIGN / ARCHITECTURE documents,
  **read in full** (capped). `collectProse` deliberately does not reach these;
  the design kind does, because this is where reasoning gets written down.
- **`commitRationale[]`**: commit messages that have a **body**. A subject says
  what changed; a body is where an author records why. Costs one extra `git log`.
- **`coverage`**: how many candidate files were actually opened, so silence can
  be told apart from "not scanned". Absence of evidence must itself be
  reportable.

**The extra cost is paid only when `kind === "design"`.** Reading design docs in
full and the second `git log` do not run for an onboarding brief.

`briefToMarkdown` renders this as clean markdown for the prompt. Budget it:
if it would exceed ~40KB, drop the lowest-value sections first (commit subjects,
then TODO samples, then tree depth) and note what was dropped.

A **design** brief renders under a larger budget (**~90KB**) and sheds in a
different order: the onboarding-shaped sections go first (directory tree, file
inventory, TODO samples), the author's own reasoning last. Note what was
dropped, as always.

---

### 3c. The `code` block (`opts.kind === "code"`)

An **index of coordinates, not a copy of the code**: the authoring model has
Read/Glob/Grep, so the useful thing to hand it is precise locations to open.

- `imports[]`: external libraries actually imported (`{name, count, sites[]}`),
  collapsed to bare package roots, sorted by frequency. Usage is a different
  fact from a manifest declaration.
- `localImports[]`: first-party modules by import count. Distinguishing these
  matters: `from src.contract import ...` looks exactly like a third-party
  package until you notice `src/` is a directory in the repository.
- `constructs[]`: teachable language constructs with a file:line for each
  (`{label, count, sites[]}`). One file is a curiosity; thirty is house style.
- `declaredNotImported[]` / `importedNotDeclared[]`: the gap between manifest
  and reality, reported rather than smoothed over.
- `hosts[]`: external services, **hostname only**. Paths and query strings are
  never collected, because that is where credentials hide.
- `envVars[]`: environment variable **names only**; no value is ever read.
- `coverage`: files opened vs available, so absence is distinguishable from
  "not scanned".

Harvested inside the existing text scan (a regex sweep, no extra I/O) and only
assembled when `kind === "code"`. Renders under a 60KB budget, shedding prose
and tree depth before the import and construct tables, which are the document's
whole subject.

### 3d. The coverage map (`brief.coverageMap`, every kind)

The goal is a document that leaves no part of the project silently skipped.
Asking for that in the prompt is not a mechanism (§4.6 learned this about
diagrams), and listing every file is not a document. So the brief derives an
explicit, bounded list of **parts**, the prompts ask for each one to be marked,
and the generator counts the markers (§4.7).

```jsonc
{
  "parts": [
    { "id": "lib-brief-js", "path": "lib/brief.js", "label": null,
      "kind": "source",            // source|tests|docs|ci|schema|data|scripts|examples|assets|config|other
      "importance": "core",        // core|supporting|minor
      "weight": 15,                // the score importance is ranked by
      "files": 1, "bytes": 117000,
      "members": null,             // a group's file or directory names (≤ 12)
      "scope": ["lib/brief.js"],   // files a teaching check may search (≤ 40, code first; §4.8)
      "description": "JavaScript, 115 KB; ranked entry point; 2 file changes in the last 400 commits; header: \"Ground Control Forge: the repo brief.\"" }
  ],
  "maxParts": 28, "totalFiles": 74, "groupedFiles": 22, "truncated": false
}
```

How the parts are formed (`buildCoverageMap`), bounded at **28 parts** however
large the repository:

1. Each **top-level directory** is a part. Root files are read by role:
   source files stand alone (up to 6, entry points first; the rest become one
   "Other source files at the root" group), and documentation, build and
   configuration, data and anything else each become one **group** part.
2. If that is already over budget, the lightest top-level directories fold
   into one "Smaller top-level directories" group whose members are named.
3. Then, while the budget allows, the **heaviest source directory is split**:
   its subdirectories become parts, its source files that carry at least 1.5%
   of the repository's source bytes (or are entry points) become parts, and
   the remainder becomes one "`dir/`: the other files" group. A directory
   holding exactly one directory (`Sources/App`) is descended into for free.
   Tests, docs, data and assets are never split: one part each is enough.

**Every file lands in exactly one part**, so the sum of `files` equals
`totalFiles`; the tests assert it on a sprawling fixture.

`weight` = share of source bytes (0–100) + share of git churn over the last 400
commits (0–30) + an entry-point bonus (20 for the top-ranked entry, 6 for any
other). **Core** parts are the heaviest *source* parts that together carry half
the source weight (at most 8), plus whichever holds the top entry point. Only
**program code** is eligible: a part must have program-code bytes making up at
least half of its source bytes, where stylesheets and markup (CSS, SCSS, HTML,
SVG, XML, Markdown) count as source but not as program code. Generated,
vendored, minified and lock files (`*.min.*`, `*.bundle.*`, `*.d.ts`, `*_pb2.py`,
`*.lock`, `*-lock.json`, anything under `generated/`, `vendor/`, `third_party/`,
`dist/`, `build/`, …) carry no source weight at all. Tests, docs, config, CI,
data, assets, scripts and examples are never core. Tests and
schemas are always at least **supporting**; other code is supporting from
weight 4, non-code from weight 10; everything else is **minor**.

Each `description` is assembled from facts only: language and size or file
count and dominant extension, the entry point it holds, the manifest it
declares, its churn, and the first sentence of the header comment its author
wrote (harvested inside the existing text scan, so it costs no extra I/O; a
licence header or a bare path is skipped).

`briefToMarkdown` renders the map as a table right after the entry points, and
**never sheds it**: the document is measured against it, so a brief that lost
it would fail every document for parts the author was never shown.

---

## 4. The generator - `lib/generate.js` (Agent D)

```js
export function claudeAvailable() -> {available: bool, version: string|null, path: string|null}
export function startGeneration(opts) -> Job      // returns immediately
```

`opts`: `{ project, brief, kind, tier, model, audience, jobId, stagingPath }`.
`kind` defaults to `"onboarding"` and selects the prompt builder: `authoringPrompt`
(§7) for onboarding, `designPrompt` (§7b) for design. Everything else about the
spawn is identical: same argv, same read-only tools, same validation.

**Spawn contract**: `child_process.spawn`, argv array, never a shell string:

```
claude -p
  --model <model>                     default "claude-opus-5-5"
  --output-format stream-json --verbose
  --add-dir <project.path>
  --allowedTools Read Glob Grep
  --permission-mode acceptEdits
  --append-system-prompt <house style spec from lib/house-style.js>
```

The prompt (stdin or argv) is the authoring instruction plus the brief.
- `cwd` is the **project directory**, so relative reads resolve naturally.
- Do **not** pass `--bare`: it forces API-key auth and this user has none.
- Env: pass through `process.env`; never inject secrets.
- **Timeout 20 minutes**, then SIGTERM, then SIGKILL after 10s. A timed-out job
  reports `failed` with a clear reason: never a partial file presented as done.
- Parse `stream-json` line-delimited events; surface a readable progress line per
  event (`reading src/main.py`, `writing…`). Malformed lines are skipped, never
  fatal. The final `result` event carries `result`, `total_cost_usd`,
  `duration_ms`, `is_error`: record all of them.
- `stderr` is captured for diagnostics but is not failure on its own (hook
  warnings appear there routinely).

**Output handling.** The model returns the artifact on stdout. Before staging:
1. Strip a wrapping ```html fence if present.
2. Trim anything before the first `<` and after the last `>`.
3. Validate: non-empty, ≥ 2KB, contains `<title>` and `<style>`, and has no
   `<script src=`, no `http://`/`https://` in `src`/`href` on `link`/`script`/
   `img` (self-contained rule), and no obviously unclosed `<style>`.
4. On validation failure → job `failed` with the reason; the raw output is kept
   at `<jobId>.raw.txt` for debugging. **Never stage invalid HTML as success.**

`Job` (also the shape reported by the API):

```jsonc
{
  "id": "job_a1b2c3", "projectId": "r-log", "projectName": "rLog",
  "kind": "onboarding", "tier": "authored", "model": "claude-opus-5-5",
  "state": "queued|running|done|failed|cancelled",
  "startedISO": "...", "endedISO": null,
  "progress": [ { "atISO": "...", "text": "reading CLAUDE.md" } ],  // capped at 200
  "stagingPath": "/abs/.forge/r-log/job_a1b2c3.html",
  "bytes": 48210,
  "costUsd": 0.42, "durationMs": 91000,
  "error": null,
  "shape": { "words": 3810, "minutes": 16, "paragraphs": 73, "diagrams": 2,
             "decisions": 3, "reveals": 1, "folds": 2, "tables": 4,
             "snippets": 5, "longestParagraph": 88, "longestProseRun": 3 },
  "coverage": { "total": 24, "covered": 23, "ratio": 0.96,
                "core": { "total": 4, "covered": 4 },
                "missing": [], "thin": [ { "id": "root-config", "words": 3, … } ],
                "unknownIds": [], "repaired": true, "listed": ["root-config"] },
                // template/local tiers: "mode": "listed", no repaired/listed
  "teaching": { "core": { "total": 3, "passed": 3 }, "supporting": { "total": 12, "passed": 11 },
                "rubric": { "status": "ok", "avg": 4.2, "scored": 15, "unscored": [], … },
                "rewritten": ["lib-brief-js"],
                "parts": [ { "id": "lib-brief-js", "pass": true,
                             "checks": { "pass": true, "missing": [], "problems": [], "exempt": [] },
                             "rubric": { "scores": { "accurate": 5, "why": 4, "followable": 4, "connected": 4 },
                                         "mean": 4.3, "pass": true, "problems": [] },
                             "rewritten": true, … } ] },
  "turns": [ { "purpose": "write", "costUsd": 0.61, "durationMs": 540000, "ok": true },
             { "purpose": "review", "costUsd": 0.12, … }, … ],   // costUsd above is their sum
  "suggestedFilename": "ONBOARDING.html"   // "DESIGN.html" when kind is "design"
}
```

### 4.6 Shape: the wall-of-text gate

The prompts have asked for diagrams since the beginning, in the words "expected,
not optional". A real generated artifact was then measured at **3810 words
across 73 paragraphs, with zero diagrams, zero decision cards, zero folds and
zero reveals**, and it shipped, because nothing counted. Asking harder is not a
mechanism. Counting is.

`measureShape(html)` runs on every finished artifact and records the structures
whose absence turns a document into an unbroken column of prose. The report
rides along on the job and is shown to the reader next to the size and the
duration, because "16 min read, no diagrams" is a fact they can act on and
"70 KB" is not.

`validateShape(shape)` fails the job in exactly one case:

> the document is **1500 words or more**, and has **no diagram at all**, and
> **weighs no decision at all**.

Everything about that bar is deliberate:

- **Short documents are exempt.** The prompts ask for an honest stub when a
  repository is thin, and a stub needs no diagram. Gating one would push the
  model into padding, which is the failure this whole area exists to prevent.
- **One diagram or one decision card is enough to pass.** This is not a style
  score. A generation costs minutes of the user's subscription, and thin is the
  author's call; only the total absence of both is a defect.
- **The length of the longest unbroken prose run is reported but not gated.**
  An earlier version of the rule required one, and the very document that
  prompted this work passed it: its runs are only five paragraphs long, because
  headings break them up. Headings do not make a wall of text readable.

### 4.7 Coverage: every part, or a named reason why not

`measureCoverage(html, coverageMap)` runs on every finished artifact. The
prompts (§7) ask for the element that addresses each part to carry
`data-part="<id>"` (several ids, space-separated, when one element genuinely
explains several parts). For each marker the generator finds the element's
extent and counts the words inside it. A part is **addressed** when some
element marked with its id holds at least **6 words** (a sentence, not a bare
path), and a **core** part only at **50 words**: core parts are meant to be
taught, and a table row for the module everything depends on is the inventory
this exists to prevent. Unaddressed parts are reported as `missing` (no marker)
or `thin` (a marker on too little text); ids not on the map are reported in
`unknownIds` and count for nothing.

Then, in order:

1. **Repair, once.** If any part is unaddressed and the first turn reported a
   `session_id`, Forge resumes that same session (`--resume`, same read-only
   tools, an 8-minute limit) with a prompt naming exactly the skipped parts and
   asking for HTML fragments only, one `<section data-part>` per core or
   supporting part and one table for the minor ones. A fragment is accepted
   only if it carries a marker and contains no `<script>`, `<style>`, frame,
   whole document or remote reference; it is spliced at the end of `<main>`,
   and kept only if the page still validates and coverage went up. Cancelling
   during the repair cancels the job; any other repair failure leaves the
   original to be gated as it was. Its usage is added to the job's.
2. **Gate** (`validateCoverage`). Superseded by §4.9: the repair is now up to
   `COVERAGE_ROUNDS` (3) rounds while each adds coverage, and a gate failure
   is no longer a refusal. It becomes an entry in `issues`, named at the top
   of the page, and the parts are listed from facts. The gate still fires in
   these two cases:
   - a **core** part is missing or thin, because a line of repository facts is
     no substitute for teaching the part a reader most needs; or
   - fewer than **80%** of all parts are addressed, because at that point the
     document covers a different, smaller project.
3. **List the rest.** Whatever minor or supporting part is still unaddressed is
   appended at the end of `<main>` as a `section[data-coverage="facts"]`: a
   table of each part's evidence description, headed as Ground Control's
   listing rather than the author's teaching. The job records it in
   `coverage.listed`, separately from `covered`. Refusing a ten-minute
   generation over one config row would cost more than the defect; shipping it
   with the row silently absent is the defect.

The figure is shown next to the size and reading time ("23 of 24 parts covered
· 1 listed from facts"). The data-only and local tiers are measured too, with
the core threshold off (`mode: "listed"`): they list every part from facts by
construction (§8) and cannot teach any of them, so there is nothing to gate or
repair.

### 4.8 Teaching: covered is not the same as taught

Coverage (§4.7) proves a part was mentioned at some length; fifty words that
restate a file name pass it. So every covered core and supporting part is then
checked for whether it is **taught**, deterministically first and by a
reviewer second, and a core part that is not taught is repaired in rounds and,
if still short, named on the page (§4.9).

**The deterministic checks** (`lib/teaching.js`, no model). Every element
marked with the part's id counts, so a decision card marked with that id
elsewhere on the page is part of its teaching.

| Check | Passes when | Required for |
|---|---|---|
| **grounding** | at least one claim is found in the part's **own** files (its `scope`, §3d): an identifier in `<code>` (camelCase, snake_case, dotted, called `()` or a CONSTANT, not an English word), a path in `<code>` (`looksLikePath` from lib/local.js), or a line of a `<pre>` excerpt that appears verbatim in the file; **and** no claim is *invented*: a `<code>` identifier found in no file on the map, a path that does not exist (`existsInProject`), or a multi-line excerpt none of whose lines exist. Names inside a decision card's alternatives (`ul.dalts`) or a `table.vs` are not read as claims, because they are what the repository did *not* use. A name only checkable past the 12 MB read cap is "unverifiable", never "invented". A path's `:line` suffix is ignored; a path that is not a file still counts when its text (or, for a path built with `path.join`, each of its pieces) appears in the code, which covers routes, served URLs, placeholder patterns and files made at run time; a route, home-directory or absolute path that cannot be placed is "unverifiable". | core, supporting |
| **trade-off** | a `.decide` card or a `table.vs` inside the part's elements, or one reached by an `<a href="#id">` from them | core |
| **connection** | another part on the map named by its path (a file path, or `dir/` and anything under it; a root group by a member name such as `package.json`) or linked by `href="#<its id>"` | core, supporting |
| **learner check** | a `details.guess`, or any `<details>` whose `<summary>` asks a question | core |

Two exemptions, recorded on the part as `exempt`: a core part under **2 KB**
needs no trade-off or learner check (the house style calls a card with no real
alternative a costume), and a project with no other part needs no connection.
The coverage map, like the rest of the brief, skips directories git ignores (build output such as a copied app bundle), so a document is never asked to teach the same code twice. Files are read once per generation through the brief's sensitive-file gate,
binaries skipped, 512 KB per file and 12 MB in all.

**The rubric review.** One fresh, read-only `claude` session (same argv, same
`Read`/`Glob`/`Grep` allow-list and deny-list, same stripped environment, same
`runClaudeTurn` plumbing, a reviewer's system prompt instead of the house
style) gets the document, with its stylesheet removed, inside a defused
`<<<DOCUMENT … DOCUMENT>>>` fence, plus the list of core and supporting parts
with their files, and is told to open those files before scoring. Each part is
scored 1-5 on:

| Criterion | Question |
|---|---|
| `accurate` | Does every claim, name and step check out in the files? |
| `why` | Does it explain why, not only what: the trade-off, and what the alternative would cost here? |
| `followable` | Could a newcomer follow it: terms glossed, steps in order, nothing assumed? |
| `connected` | Does it say how this part relates to the parts it uses and that use it? |

A part **passes the rubric** when no score is below **3** and the mean is at
least **3.5**. The answer is untrusted model output and is parsed defensively
(`parseReview`): the outermost `{…}` in it, fenced or not; only ids that were
asked about, each once; only integer scores 1-5 (an entry with any other value
is dropped); problems reduced to plain text with every `<`, `>` and backtick
removed, at most 5 per part and 240 characters each. Problems are never put into
the page; they reach the repair prompt only inside a fenced data block, and the
UI only as tooltip text. A review that cannot be used (malformed, scored
nothing, or the turn failed) leaves `rubric.status: "unavailable"` with its
reason, and the gate then rests on the deterministic checks alone; parts it did
not score are listed in `unscored` and are not held against the document.

**One teaching repair.** Every core or supporting part failing either the checks
or the rubric goes into one resumed turn of the authoring session, naming for
each part the checks it missed and the reviewer's low criteria, with the
specific problems as data. The answer must be one replacement
`<section data-part="<id>">` per part, and passes the same fragment safety as
the coverage repair. Each section **replaces** the part's main section (or is
appended to `<main>` when the part only had a table row) and is kept only if
the page still validates, no other part loses coverage, and the part is
measurably better: fewer checks missing, or, for a part there only for its
rubric score, still passing every check. Parts rewritten for the rubric's sake
are then **re-reviewed once**; with no fresh score, a stale score is not held
against new text, and the part moves to `unscored`.

**The gate** fires when any **core** part still fails its checks or its rubric
after `TEACHING_ROUNDS` (3) rounds of repair and re-review, naming the part and
what it lacks ("src/store.js lacks trade-off", "server.js reviewer scored
accurate 2/5"). Since §4.9 that is an `issues` entry shown on the page, not a
`weak-teaching` refusal. Supporting parts that fail are reported.

**Turns and cost.** Originally at most 4 extra turns; since §4.9 at most
**14** (`MAX_EXTRA_TURNS`) within an hour (`EXTRA_BUDGET_MS`):
coverage repair, review, teaching repair, re-review, each only when needed, so
a document that is right first time costs exactly one extra turn (the review).
Each is recorded in `turns` with its own usage and duration, `costUsd` is
their sum, and the UI says "across N model turns". Worst-case wall time is the
first turn's 20 minutes plus 8 per extra turn.

The figure beside coverage reads "core parts taught: 3/3 · rubric avg 4.2/5".
The data-only and local tiers write no prose to grade and are not checked.

---

## 5. Job registry - `lib/jobs.js` (Agent D)

In-memory map plus an event emitter. `create`, `get`, `list`, `update`,
`appendProgress`, `cancel` (kills the child), `subscribe(jobId, fn)`.
Cap at 50 retained jobs, evicting oldest finished first. One in-flight job per
project: a second request for the same project returns `409` with the running
job's id.

---

## 6. HTTP API (Agent D implements; E consumes)

| Route | Behavior |
|---|---|
| `GET /api/forge/status` | `{ claude: {available, version}, tiers: ["template","authored"], defaultModel, runningJobs: [...] }` |
| `POST /api/forge/generate` | Body `{ id, kind?, tier?, model?, audience? }`: `kind` is one of `onboarding` (default), `design`, `code`;. `kind` is `"onboarding"` (default) or `"design"`. Starts a job, returns the `Job` (202). `404` unknown project; `409` if one is already running for it; **`400` for `kind:"design"` with `tier:"template"` or `tier:"local"`**: the design kind requires the `authored` tier (§0), and the error says so rather than quietly downgrading. |
| `GET /api/forge/job/:jobId` | The `Job`. |
| `GET /api/forge/job/:jobId/stream` | SSE: `progress`, `done`, `failed` events. Same ping/cleanup discipline as `/api/stream`. |
| `GET /api/forge/job/:jobId/preview` | Serves the staged HTML (`text/html`, `nosniff`). 404 until `done`. |
| `POST /api/forge/job/:jobId/cancel` | Kills it; job becomes `cancelled`. |
| `POST /api/forge/job/:jobId/save` | Body `{ filename?, overwrite? }`. Default filename `ONBOARDING.html` for the onboarding kind, `DESIGN.html` for the design kind. Writes into the project per §2. Returns `{ savedTo, bytes }`, or `409 {error:"exists", existing:{sizeBytes,mtimeISO}}`. On success, trigger a rescan so the artifact appears in `docs` immediately. |

`audience` is a free-text hint (≤ 200 chars), e.g. "someone who has never seen
this codebase". Sanitize into the prompt as data, never as instructions.

---

## 7. Art direction - `lib/house-style.js` (Agent F)

```js
export const HOUSE_STYLE       // the art-direction spec, as a string
export function authoringPrompt({ brief, project, audience }) -> string   // kind "onboarding"
export function designPrompt({ brief, project, audience }) -> string      // kind "design", §7b
export function codePrompt({ brief, project, audience }) -> string        // kind "code", §7c
export const DEFAULT_MODEL = 'claude-opus-5-5'
```

**The look is drawn from the artifacts this user already writes** (see
`~/coding_projects/ideas/blender-30-days.html`: read it before writing this
file). It is deliberately *not* the Ground Control dashboard's obsidian/ember chrome:
an artifact is a standalone document the user may open on its own or share.

Non-negotiables for the generated artifact:

- **One self-contained `.html` file.** Inline `<style>`. No external anything:
  no CDN, no webfont, no remote image, no analytics, no `<script src>`. Small
  inline JS only if it genuinely earns its place (a collapsible section);
  the page must be fully readable with JS off.
- **Theme-aware.** Full light palette as tokens on bare `:root`; redefine only
  the changed tokens under `@media (prefers-color-scheme: dark)`. `body` gets an
  explicit token background. No color defined solely inside a media query.
- **Typography**: a serif display face for headings (Georgia / 'Iowan Old Style'
  stack), system sans for body, mono for eyebrows, labels, paths, and code.
  Uppercase letterspaced mono eyebrows above sections. Reading measure ~72ch.
- **Restraint**: one accent color used sparingly, hairline rules, generous
  whitespace, shadows no heavier than `0 1px 2px rgba(0,0,0,.06)`. No gradient
  soup, no neon, no emoji as UI chrome.
- **Responsive**: relative units, `img {max-width:100%}`, wide code, tables and
  diagrams scroll inside their own `overflow-x:auto` container. The page body
  must never scroll horizontally.
- Honor `@media (prefers-reduced-motion: reduce)` and `@media print`.
- **Diagrams are expected, and are hand-authored inline SVG.** `figure.dia >
  .diawrap > svg`, sized by `viewBox`, with a `<figcaption>` stating the claim
  the picture makes and an `aria-label` carrying the same sentence. Shapes and
  text take their colour from the `dbox` / `dline` / `dlabel` / `dsub` / `dedge`
  / `dkicker` classes in the base stylesheet, never from literal hex: a
  hard-coded colour is invisible in one of the two themes. No `<script>`,
  `<style>` or `<foreignObject>` inside the SVG. Decorative icons are still
  banned; a diagram earns its place by showing a mechanism prose cannot.

The **authoring prompt** must demand a real document, and must be explicit that
accuracy outranks polish:

- Ground every claim in the brief or in files actually read. **If something is
  unknown, say so**: an honest "this isn't documented anywhere; here's what the
  code implies" is worth more than a confident invention. Never invent a command,
  a file path, a dependency, or an architectural claim.
- Build on the project's existing prose rather than restating it.
- Required substance, adapted to what the project actually is: what this is in
  one paragraph and who it's for; why it exists / the core idea; how to run it
  (only commands evidenced in the repo); how it's put together, with real file
  paths **and an architecture diagram**; the data or domain model where there is
  one; what state it's in right now, honestly, including what's unfinished;
  gotchas and landmines; the tuning constants with what each protects; and a
  concrete "if you're picking this up again, start here" section.
- **It must teach the mechanism, not just inventory the parts.** Two to four of
  the things the project actually does get explained properly: the question in
  plain language, the obvious answer and why the code does something else, what
  actually happens step by step (with a diagram where there are stages or
  branches), and the transferable lesson. A section that names components and
  their responsibilities without answering "but how does it do that?" has not
  met this bar. The naive-approach move is evidence-bound like everything else:
  where the repository shows no sign of what the simple version failed at, state
  the contrast without inventing a history.
- **Written for a reader who does not share the vocabulary.** Real term first,
  then its meaning once in a clause, on first use only, never for terms every
  developer knows. Where more than about six accumulate, a `ul.terms` glossary.
  Assume intelligence, not knowledge.
- An empty or near-empty project gets a short honest stub, not padding. The same
  applies to diagrams: a project a sentence describes faster gets none.
- Output **only** the HTML: no prose before or after, no markdown fence.

---

### 7a. Shared content policy: `DECISIONS`, `VOCABULARY` and `PREFLIGHT`

Three blocks exported from `lib/house-style.js` and interpolated into **all
three** prompts. They exist because the same defects appeared in every kind of
document, and because guidance that lives in one prompt silently does not apply
to the other two.

**`DECISIONS`** answers the reader's actual question, which is not "what does it
use" but "why that and not the other thing". Its whole mechanism is one
distinction, and getting it wrong is what kept the trade-offs out:

| | needs evidence from the repo | example |
|---|---|---|
| a **motive** (what a person was thinking) | **yes**, and without it, do not write it | "the author chose SQLite because they wanted zero-config deployment" |
| a **trade-off** (what the technologies are) | **no**, it is true everywhere | "SQLite is a file, so there is no server to run; it gives up concurrent writers" |

The second kind is *required*. The honest-evidence rule in `designPrompt` §"THE
ONE RULE" had been quietly suppressing it: a model told never to speculate about
reasons will also decline to say what a choice costs. That section now carries a
fourth evidence category, **Analysis**, saying so explicitly. Removing it puts
the documents back to being inventories, and `test/forge-shape.test.js` guards
it by name.

Decisions are written into the `.decide` card from the house style, whose slots
(the question, the choice, the alternatives *with what each would have cost
here*, what tipped it, and what it costs you) exist because prose lets a writer
skip the alternatives without noticing and an empty slot does not.

**`VOCABULARY`** is the "assume intelligence, do not assume vocabulary" rule:
use the real term and then gloss it once in a clause, prefer the shorter word
where it is just as precise, collect more than about six such terms into a
`ul.terms` glossary, and never write "simply", "just", "obviously" or "of
course". It had lived inline in `authoringPrompt` and nowhere else, which left
the design and code documents free to assume the reader already knew every term
they used. The reader who asks for a design document is precisely the reader who
does not yet know why anyone would choose one of these things over another.

**`coverageBlock(kind, brief)`** is the fourth shared block: the coverage
requirement (§3d, §4.7) and the map's ids as a checklist. Depth follows
importance: a **core** part is taught in full in its own section (for
onboarding: what it does, how it works, why it is built that way and what that
costs, how it connects; for design: the decisions that shaped it, each marked
stated, inferred or unknown; for code: the constructs and libraries it uses,
with real quoted snippets); a **supporting** part gets a paragraph or a short
sub-section; **minor** parts get at least a real sentence each, collected in one
"the rest of the project" table. The block is explicit that this is not a
licence for an inventory, and that the decision cards, prose-run limits,
predict-then-read blocks and evidence rules all still apply inside a part's
section. `PREFLIGHT` gained a ninth count: every id marked.

**`PREFLIGHT`** is a count-before-you-emit checklist: how many diagrams, how many
decision cards, the longest run of consecutive paragraphs, the longest
paragraph, whether every section has a non-prose element. Every item in it was
already stated in prose elsewhere in the prompts and was being missed anyway.
Numbers are the difference between a hope and a defect the model can find in its
own draft.

Supporting these, the house style gained three components (`.decide`,
`table.vs`, `details.guess`) and a **RHYTHM** section with countable rules:
never more than three consecutive `<p>`, no paragraph past about 90 words, every
section carrying at least one non-prose element.

> `details.guess` is a predict-then-read block: the summary poses the question,
> the body holds the answer. Pure `<details>`, no JavaScript, and open on paper.
> A reader who has committed to a guess remembers the answer; one who scrolled
> past a paragraph does not.

---

## 7b. The design document - `designPrompt` (Agent F)

```js
export function designPrompt({ brief, project, audience }) -> string
```

A sibling to `authoringPrompt`: same file, same art direction (everything in §7
above the authoring prompt applies unchanged), different document. It runs only
on the `authored` tier (§0) and consumes the brief's `design` block (§3b).

The design document answers **why**. The decisions this codebase embodies, the
forces that produced them, the alternatives that were rejected and what rejecting
them cost. Its reader wants to **learn** from this codebase, not operate it, so
how to install it, how to run it, and where the entry points are belong to the
onboarding artifact and are not repeated here.

**Evidence discipline (non-negotiable).** Every rationale in the document is one
of exactly three things, and the document must make clear to the reader which one
it is:

| Class | Rule |
|---|---|
| **Stated** | The repository says why. Quote it and cite it: `path:line`, the commit, the design doc. The quotation *is* the claim; do not smooth a source's words into a motive it did not state. |
| **Inferred** | The repository shows a decision but never explains it. Label the inference **as an inference, in the prose the reader sees** ("the code implies", "nobody wrote this down; the shape suggests") and show the evidence it rests on, so the reader can disagree. |
| **Unknown** | Neither. Say so plainly. *"The 800ms timeout is not explained anywhere in the repository"* is a finding, and a useful one. |

**Inventing a motive is the defining failure mode of this document.** It is worse
than inventing a command. A fabricated command fails the first time someone runs
it; a fabricated reason is **unfalsifiable**: it reads as authoritative, it
survives review, and the next reader repeats it as fact. An honest "undocumented"
beats a plausible story every time. A confident, well-written, invented rationale
is the worst artifact Forge can produce.

Further requirements:

- The `design` block is the author's own words and **outranks anything the model
  reasons out**. Start there; use `Read`/`Glob`/`Grep` to check claims against the
  actual code, which is the entire reason this kind requires the `authored` tier.
- Use `coverage` honestly: "the repository does not say" and "this was not
  scanned" are different statements and must not be conflated.
- Undocumented constants are material, not filler. A magic number with no
  explanation is a decision whose reason was lost; reporting it is the document
  doing its job.
- A project with no recorded reasoning gets a short honest document saying so:
  never a reconstructed narrative.
- Output **only** the HTML: no prose before or after, no markdown fence.

---

## 7c. The code breakdown - `codePrompt` (Agent F)

```js
export function codePrompt({ brief, project, audience }) -> string
```

Sibling to `authoringPrompt` and `designPrompt`; authored tier only. Consumes
the `code` block from §3c.

Onboarding answers "how do I work in this?", the rationale document answers
"why is it built this way?", and this answers "what am I actually looking at?"

**Its defining failure mode is the invented code sample**: not an invented
command, which fails loudly when run, and not an invented motive, which §7b
guards against, but a snippet that *looks* like this codebase and does not
exist in it. It teaches a false fact and survives review. So:

- Every snippet is copied from a file actually opened, labelled with its path.
  Never composed "in the style of" the code, never a cleaned-up version passed
  off as what is there, never an example from a library's own documentation.
- A simplified form is allowed only when declared as such AND shown alongside
  the real one. Elisions are marked.
- Libraries are described by what they do **here** (which functions, which
  options, what is deliberately unused), never by what the package does in
  general. Ordinary usage gets a line; surprising usage gets the space.
- Environment variables appear by **name only**. No value is read or guessed.

A project with few dependencies and no unusual syntax gets a short, accurate
page; "this code is plain and uses no unusual constructs" is a finding.

---

## 7d. The system design document - `systemPrompt` (Agent F)

```js
export function systemPrompt({ brief, project, audience }) -> string
```

Sibling to the other three; authored tier only. Its brief carries **both** the
`design` block (§3b: stated reasons and named constants give its trade-offs
their numbers) and the `code` block (§3c: imports, hostnames and environment
variable names are the seams), rendered under the design budget and shedding
plan, whose later levels also cap the library and construct lists.

The rationale document asks "why is *this* codebase built this way?" and is
deliberately short when little reasoning is recorded. This one uses the
codebase as a worked example to **teach system design**, and most of its
substance is analysis (§7a: what technologies and shapes are, true
everywhere), so it stays rich for a repository that wrote nothing down.

**Its defining failure mode is the invented architecture**: a box on the map
that does not run, an arrow that carries nothing, a "cache layer" drawn
because systems usually have one. A wrong diagram teaches a wrong system with
total authority. So:

- Every box names the file or configuration that makes it real; an external
  party gets a box only once the line that talks to it is found.
- Every arrow states its mechanism (HTTP, SSE, pipe, file, signal, call) and
  its payload.
- Motive needs evidence, analysis does not (§7a). Alternatives are analysis,
  and each says concretely what it would mean *here*: what you would add, gain,
  and lose.
- Every counterfactual is labelled "Hypothetical" and drawn with `dbox.q`.
- No invented measurements: numbers in the code are quoted with their file;
  general orders of magnitude are labelled as such.

**Counted** (`validateSystem` in `lib/generate.js`, on the shape report): exactly
one `figure.dia[data-system="map"]` always; past 1200 words, also a
`figure[data-system="trace"]` sequence diagram and at least two weighed choices
(`.decide` or `table.vs`). The `data-system="alternative"` diagram is asked for
and counted but never gated: a system whose choices were all forced has no
honest alternative to draw. A miss is repaired in the same session for up to
`WHOLE_ROUNDS` rounds, a round kept only if it fixes something without losing
more than 15% of the words; anything left becomes an `issues` entry (§4.9).

**Built for learning system design, interview prep included.** The map speaks
the general vocabulary first and this codebase second: every label is a
component's general role ("request router", "short-term cache", "job queue"),
every sub-label the specific file or setting. Each component is drawn in its
**component shape** (below) and wrapped in a link to a `section.comp` card:
what this kind of component is in general, what it is here, why it is here,
what it talks to, what is usually used for the role (Redis, Postgres, Kafka,
an API gateway), and how to name and defend it in an interview. A vocabulary
table then maps the standard building blocks (load balancer, cache, queue,
CDN, ...) onto this system, or says what requirement would bring each in.

**Component shapes** (`SHAPES` in `lib/artifact-parts.js`, taught to every kind
through the house style's DIAGRAMS section): service, separate process, durable
store (cylinder), in-memory state, file, queue, client UI (browser window),
program/CLI, external service (cloud), person, check/gate. Each is a fixed
template in a 160 x 64 cell, placed with one translate and marked
`data-shape`; strokes and fills come from classes (`dbox`, `dglyph`), so both
themes work. Each kind also has its own colour, a stroke and a tint per theme
(`--k-<kind>` and `--k-<kind>-bg`), applied by the stylesheet from `data-shape`
(and a legend swatch's `data-kind`), never by the model: blue service, violet
process, green store, amber memory, olive file, magenta queue, cyan client and
person, slate CLI, orange external, red gate. A map using two or more shapes
carries a `g[data-legend]`.

**Connections teach too.** Every arrow on the map is a link (with an
invisible wide `.dhit` stroke so it is easy to hit) to a `section.conn` card:
what the mechanism is in general, how it is used here, whether the caller
waits, why this and not the alternatives, what happens when it fails, and how
to discuss it in an interview. A "How the parts talk to each other" section
follows the map with one row per arrow. The cards live in one reference
section near the end.

**Popups, added by Forge.** For the system kind, after every repair and before
staging, `injectPopups` (`lib/artifact-parts.js`) adds one inline `<style>` and
`<script>` (marked `data-gc-popups`, added once) so a click on a map link opens
its card in a modal `<dialog>` instead of jumping. Forge's code, not the
model's, so it is the same in every document. Without JavaScript (and in the
dashboard's sandboxed preview, which does not run scripts) the links still
jump to the cards. The system figures break out of the reading column to the
window's width (up to 1240px) instead of scrolling sideways.

**Why this tool, as reasoning.** Every card's "why" is an `ol.why` of four
steps: what this system needs from it (with the code's numbers), the options a
designer would weigh, why this one wins here, and what would change the
answer. Most code is now written with an AI assistant, so there is usually no
human motive to report; the card teaches the reasoning instead, and quotes the
repository only where it states one.

**The cards are written in their own turns.** A document plus a card for every
box and arrow did not fit one turn: a real run read for twenty minutes and ran
out of time writing. So the first turn leaves an empty
`section[data-gc-cards]`, and Forge then resumes the session to ask for the
cards the map links to (`mapLinkTargets`), components then connections, in
batches of `CARD_BATCH` (10), each turn bounded like a repair. Only asked-for,
safe cards of the right kind are kept (`cleanCards`) and spliced into that
section. Cards still missing are named on the page, never fixed by a
whole-document rewrite.

**Written for a beginner.** The system document assumes a reader new to system
design and overrides the house style's "do not explain what any developer
knows". It opens with a primer (`section[data-system-primer]`): six to eight
ideas from the problem they solve to the box on the map where they show up.
Every card opens with an "In plain words" row, every term and tool gets a plain
clause where it first appears, each new idea gets one everyday comparison, and
the concept sections end in a "Check yourself" reveal. `validateSystem` counts
the primer (past 1200 words) and "In plain words" on at least 70% of cards.

**The same map, later.** A section about particular parts carries
`data-map-focus="<card ids>"`; `addFocusMaps` (run before `injectPopups`)
places a copy of the real map under its heading with those parts highlighted
and the rest dimmed, ids suffixed so nothing collides. Copied, never redrawn.

`validateSystem` also counts: at least 70% of cards with an `ol.why`; past 1200
words, at least two `data-map-focus` sections; and inside the map, at least three arrows linked to
connection cards that exist; at least two shape kinds; a
legend; every `data-shape` component linked to a card that exists on the page;
and no more than half the labels being file or function names.

The base stylesheet gained `.dzone` (a dashed boundary drawn around boxes that
share a process, machine or network), `.dzone.t` (a trust boundary) and
`.dzlabel`, because a system map without its boundaries hides half of what it
is teaching.

---

## 8. Deterministic artifact - `lib/artifact-template.js` (Agent F)

```js
export function renderArtifact(brief, opts) -> string   // complete HTML document
```

Same house style, built from facts alone, no model. It is both the `template`
tier and the **onboarding** kind's safety net; there is no design-kind
equivalent, and none is to be built (§0). Include: title and one-line identity; a stat band
(files, size, commits, languages, last activity); a language composition bar; a
90-day commit heatmap; the document index; entry points and run commands; the
directory map; **every part on the coverage map** (§3d), one row each with its
evidence description and its `data-part` marker, minor rows folded when the
list is long; recent commits; TODO samples; and an honest "what we could not
determine automatically" note. The coverage table is `coverageTable(parts)` in
`lib/artifact-parts.js`, shared with the generator's listing of skipped parts
(§4.7), so the no-model tier addresses every part of the project too. Escape every interpolated value: repository
content is untrusted.

`lib/artifact-parts.js` holds the shared HTML/SVG builders (stat band,
composition bar, heatmap, tree, escaping helpers) so both the template and any
future consumer use one implementation. Pure functions, no I/O.

---

## 9. UI (Agent E)

On the project detail view, a **Forge** panel:

- Primary action, labelled for the selected kind: **Create onboarding artifact**
  / **Create design document**. Disabled with an explanation when `claude` is
  unavailable: for onboarding, offer the `template` tier instead, which always
  works for that kind.
- Controls before launching: kind (Onboarding / Design), tier (Authored /
  Data-only), model, and an optional one-line audience hint.
- **Choosing Design restricts the tier control to Authored** and says why, rather
  than letting the user submit a request the server will reject with `400` (§0,
  §6). When `claude` is unavailable, Design is disabled outright with its reason:
  there is no data-only design artifact to offer.
- While running: a live progress log fed by the SSE stream, elapsed time, and a
  **Cancel** control. Reconnect with backoff if the stream drops. Navigating away
  and back must re-attach to the running job, not orphan it.
- On completion: the artifact in a sandboxed iframe (`sandbox="allow-same-origin"`)
  from the preview route, plus **Open in new tab**, **Save to project…**, and
  **Discard**.
- Save flow: filename field (default `ONBOARDING.html`, or `DESIGN.html` for the
  design kind), explicit confirm, and a clear second confirmation if the server
  returns `409 exists`. On success, show where it was written and refresh the
  project so the new doc appears.
- Failures render the reason plainly and offer Retry and Use data-only artifact.
  For a failed **design**, **code** or **system** job, offer Retry only: data-only is not an option for
  that kind, and must not be presented as one. Never show a spinner with no
  terminal state.

Follow `CONTRACT.md` §3 tokens and §5 conventions; the Forge panel must look
native to the dashboard, not bolted on.


### 4.9 Fix as it goes: no failure another turn could fix

A shortcoming Forge can measure is something Forge repairs, not a reason to
fail the job. In order:

1. **First turn.** A timeout resumes the same session with a "finish now"
   prompt (`FINISH_TIMEOUT_MS`); a non-zero exit or a model error is retried
   once from the start. Spawn errors, a usage limit, and a second failure go to
   step 6.
2. **Mechanical repair** (`repairMechanically`): remote scripts and stylesheets
   removed, remote media sources dropped (alt text kept), a missing `<title>`
   or `<style>` inserted. No model involved.
3. **Unusable HTML** still invalid after step 2 is sent back in the same
   session for the whole corrected document, up to `WHOLE_ROUNDS` (2) times.
   Still invalid: step 6.
4. **Shape, coverage, teaching** (§4.6–4.8) are each repaired in rounds in the
   same session. A round's result is kept only if it measurably helps, and two
   rounds without progress stop that loop.
5. **Ship.** Anything still short after its rounds becomes an entry in
   `issues`, shown in a `aside.gc-known-gaps` at the top of `<main>` and
   beside the result in the dashboard. State is `done`.
6. **Facts page** (`stageFacts`): when the model cannot produce a usable page
   at all, the data-only artifact is staged with the reason at the top, and
   the job is `done` with `fallback: { reason }`. A job is `failed` only when
   even this cannot be built, or on cancel and staging errors.

The local tier follows step 6 for its own failures.

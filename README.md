# Ground Control

A live dashboard over the projects you point it at, and a place to work from,
not just look at.

Give it a folder of repos, a single project from anywhere on disk, or any mix of
the two, and it tells you what state everything is in, which projects have coding
agents running in them right now, and puts each project's onboarding document one
click away. It can write that document when one doesn't exist, open any project
in your editor, and help you clear out the folders that turned out to be nothing.

## Run it as an app

```bash
./build-app.sh --install          # builds GroundControl.app into ~/Applications
```

Then launch it from Launchpad, Spotlight, or the Dock. It is a native macOS
application (its own icon, window, and menu bar) wrapping the dashboard in a
`WKWebView`. A Swift shell rather than Electron: **1.9 MB instead of ~150 MB**,
and it launches instantly.

The app owns the server. It finds Node itself (a Finder-launched app inherits
almost no `PATH`), picks a free port on every launch so it never collides with a
server you started by hand, and takes the server down when you quit. That holds
even on a force-quit: the child runs in its own process group behind a watchdog
holding a pipe the app owns, so the server dies with the app whether it exits
cleanly or is `kill -9`ed. Server output goes to `~/Library/Logs/GroundControl/server.log`.

Built locally, the bundle carries no quarantine flag and opens without a
Gatekeeper prompt.

## Or run it as a server

```bash
./bin/ground-control                      # watch the folders you've added
./bin/ground-control ~/other/projects     # also watch this one, just for this run
./bin/ground-control --port 8080          # different port
./bin/ground-control --no-open            # don't launch a browser
```

Default port `7377`. On a first run with nothing added yet it starts on
`~/coding_projects`; after that the folders you add from the dashboard are the
folders it watches, and a path on the command line is a one-off rather than a
setting.

**No dependencies.** Node standard library and vanilla browser JS: no npm
install, no build step, no CDN. `node server.js` is the whole thing.

---

## The folders it watches

Ground Control watches a **list** of folders, not one directory, and the list is
yours. Two kinds, freely mixed:

- **a folder of projects**: every folder inside it becomes a card, the way
  `~/coding_projects` always worked
- **one project**: a single folder anywhere on disk becomes a single card

Add one by **dragging it onto the window**, with the system folder chooser, by
browsing from inside the app, or by pasting a path (`~/…` and `file://` URLs
both work). Ground Control looks at the folder first and tells you what it found,
"one project, a git repository", or "11 folders inside it, each becoming its own
card", and lets you flip that reading with one click before committing.

The list lives in `~/.ground-control/sources.json` and survives restarts. System
folders and your bare home directory are refused, with a sentence explaining why,
rather than accepted and then quietly walking 200,000 files.

**Removing a folder takes it off the dashboard and does nothing else.** Nothing
on disk is moved, renamed, or deleted: that is Reclaim's job, behind a typed
confirmation.

With one folder watched, none of this is visible: the header shows its path the
way it always did. With several, cards gain a small chip naming where they came
from and the toolbar gains a folder filter.

A dragged folder is the awkward case, because browsers hand over a folder's
*name* and deliberately withhold its path. Ground Control tries the drag's
`file://` URL first, then the macOS app's own drop handler (which has the real
path), and only then falls back to searching your home directory by name, and
even then it asks you to confirm the hit rather than adding it on a guess.

## The grid

One card per project: a status dot, why it has that status ("27 commits this
week", "last commit 2 years ago"), what it's built in, an opening line pulled
from the project's own documentation, and counts of docs, TODOs, and uncommitted
files. Filter by text, status, stack, or agent activity; sort four ways. Filter
state lives in the URL, so a reload keeps your view.

Status comes from real activity: the last commit for a clean repo, the newest
file for a dirty or non-git folder:

| | |
|---|---|
| `active` | touched in the last 7 days |
| `recent` | 7–30 days |
| `idle` | 30–120 days |
| `dormant` | older than 120 days |
| `empty` | no files yet |

A project page adds a 90-day commit heatmap, language composition, every
document grouped by kind, the file tree, recent commits, and which files are
dirty. The reader renders markdown properly: headings, tables, nested lists,
syntax-highlighted code: with a table of contents. Projects whose explainer is
a rendered HTML page open that page in a sandboxed frame.

## Reading the files themselves

The file tree is not a listing, it is a way in. Click any file and it opens in
the reader; click a folder and it folds away. Source files arrive
syntax-highlighted with line numbers, images and PDFs are shown rather than
described, and audio and video get a player that downloads nothing until you
press play.

A file that genuinely has nothing to show says so. Binary is detected rather
than assumed, by extension and then by looking at the first few kilobytes, so a
compiled binary or a database file gets one honest sentence and a link to the
raw bytes instead of a screenful of noise. Text stops at 2 MB, which is the
point where holding a file in the browser stops being kind; the limit is on
text, so a large image or video still previews fine.

## Finding the onboarding doc

Discovery searches the project root and any one subdirectory (skipping
`node_modules`, virtualenvs, build output, and dot-directories), then picks one
document to feature:

1. Anything named `ONBOARDING` / `GETTING_STARTED` wins, at any depth.
2. Otherwise the best root-level document, preferring `CLAUDE.md` → `README` →
   `DESIGN`/`ARCHITECTURE`/`ADR` → other markdown → an HTML artifact.
3. Only if the root has nothing, a nested document.

The card blurb is the first real paragraph of that document, with badges,
headings, and code fences skipped.

## Forge: writing the document

When a project has no good explainer, Forge builds one: a single self-contained
HTML artifact, theme-aware, with the project's composition bar, commit heatmap,
entry points, and run commands rendered from real data.

Two tiers. **Data-only** needs no model at all and always works offline.
**Authored** shells out to the authenticated `claude` CLI with *read-only* access
to the repo (Read/Glob/Grep: never Write, Edit, or Bash), so what it writes is
grounded in code it actually read.

Authored generation runs on your **Claude subscription** via the CLI's existing
login. There is no API key anywhere in this feature, and the subprocess
environment has `ANTHROPIC_API_KEY` deliberately stripped so a key in your shell
can't silently move generation onto metered billing. The cost figure shown is a
list-price equivalent, not a charge.

### What the document has to do

The point is not an inventory. A document that says "it stores sessions in
SQLite" has told you a fact you could have got from the imports; one that says
what SQLite buys here, what it costs here, and what Postgres or a JSON file
would have done instead has taught you something you can take elsewhere. So
every document is required to weigh its decisions, in a **decision card** with a
slot for the alternatives and what each would have cost.

That works because of one distinction. A *motive* is a claim about what a person
was thinking ("the author chose SQLite because they wanted zero-config
deployment"), and without a comment or a commit saying so, Forge will not write
it. A *trade-off* is a claim about what the technologies are ("SQLite is a file,
so there is no server to run; it gives up concurrent writers"), which needs no
evidence from your repository because it is true everywhere. The second is the
part readers want, and it was going missing because the rule against inventing
reasons had been over-applied into silence.

The other half is shape. Documents kept coming out as unbroken columns of
paragraphs, so the house style now carries countable rules (never more than
three consecutive paragraphs, none longer than about 90 words, every section
carrying something that is not prose) and three components that hold the
content: the decision card, an option comparison table, and a **predict-then-read
block** that poses a question and hides the answer behind a `<details>` until
you have made a guess.

And Forge now counts. Every finished artifact is measured (words, reading time,
diagrams, decision cards, folds, reveals, longest paragraph, longest unbroken
run of prose), the numbers are shown next to its size, and a document of 1500
words or more with **no diagram and no decision anywhere in it** goes back to
the same session to be reworked. The prompts had asked for diagrams since the
beginning; a real artifact still came out at 3810 words with zero. Asking
harder is not a mechanism; measuring and sending it back is.

The same goes for **covering the whole project**. A document can read well and
still never mention the one module you needed. So the brief derives a
**coverage map**: the repository grouped into at most 28 parts (top-level
directories, the heaviest source directories split into their modules, small
files folded into named groups such as "Build and configuration files"), each
with an id, an importance, and a one-line description assembled from the files
themselves. Depth follows importance: **core** parts are taught in full,
**supporting** parts get a paragraph, **minor** parts a sentence each in one
"rest of the project" table, so full coverage does not turn into a file list.
Every part's treatment carries a `data-part` marker, and Forge counts them. A
document that skips parts is asked for exactly those, in up to three rounds in
the same session, for as long as each round adds something; any part still
missing after that is listed from repository facts at the end of the page
rather than left out silently. The data-only artifact lists every part too. The figure ("23 of 24
parts covered") sits next to the reading time.

Covered is not the same as **taught**, so each core part is then checked for
four things a regex can count: **grounding** (a real identifier, path or
excerpt from that part's own files, and no `<code>` name that exists nowhere
in the repository), a **trade-off** (a decision card or comparison), a
**connection** to another part by its path, and a **question for the
learner** (a predict-then-read reveal). Supporting parts need grounding and a
connection. Then a separate read-only session opens the files and grades each
core and supporting part on a fixed rubric (accurate against the code,
explains why, a newcomer could follow it, connects to the rest; 1-5 each, a
pass needs no score below 3 and a mean of 3.5). Its JSON answer is untrusted
and parsed defensively. Whatever fails either goes back through one repair
turn naming the specific problems, rewritten sections replace the old ones
only where they measurably improve, and rewritten parts are re-reviewed, for
up to three rounds while they keep improving. All of it is bounded (14 extra
turns and an hour at most) and in the usage figure; a document that is right
first time costs one (the review). The result reads "core parts taught: 3/3 ·
rubric avg 4.2/5". Only program code can be core: stylesheets, markup,
generated, vendored and lock files never are.

**Forge fixes as it goes; it does not fail over something it could fix.**
Mechanical defects (a missing title or stylesheet, a link to a remote script
or font) are repaired without the model. An unusable answer, a wall of prose,
skipped parts and weak teaching each go back to the same session, round after
round, and a round is kept only if it measurably helps. A first turn that runs
out of time is asked to finish instead of being thrown away; a CLI that exits
with an error is retried once. Whatever is still short after the rounds is
named in a box at the top of the page and beside the result, never turned
into a failed job. And when no model can produce a page at all (no `claude`,
a usage limit, a crash twice over), you still get the data-only page built
from repository facts, saying why. A job fails only if even that cannot be
built.

Generated artifacts go to a `.forge/` staging area. **Saving into a project is a
separate, explicitly confirmed action**, and it refuses to overwrite an existing
file without a second confirmation.

## Workbench: open, hop, and watch

Every project has an **Open** control: VS Code, Cursor, Xcode (Swift projects
only), Finder, or Terminal. From the reader, "open in editor" jumps to that file
and line. `Cmd+K` opens a fuzzy switcher for hopping between projects; `Cmd+Enter`
opens the highlighted one in your editor.

Ground Control also shows which projects have **coding agents running in them right
now**: a live pulse on the card, what the agent is currently doing, and a
timeline of recent activity on the project page, read from Claude Code's own
session transcripts. It **observes only**: it never signals or kills an agent,
never writes anything under `~/.claude`, and surfaces short status labels rather
than your conversations.

## Run: one button that gets a project going

Every project page opens with a **Run project** button. Ground Control reads the
folder, works out every command it takes to start it, shows you that list, and
when you press the button runs all of it in order: no terminal.

**It runs the thing, not just the commands.** A website opens in your browser
once it actually answers (not merely once it prints an address, and never on a
port another program was already holding). A desktop app starts as the app:
Electron and Tauri projects open their window, Flutter runs as a macOS app, and
a macOS Xcode project is built (into a cache outside the project) and launched,
so Stop quits it. An iOS app still opens in Xcode, because it needs a Simulator.
Programs that ask questions with `input()` get a box under the log to answer in.

What it plans comes from the project's own files:

- **Node**: the package manager from the lockfile (npm, pnpm, yarn, bun), an
  install only when `node_modules` is missing or stale, then the `dev` script
  (or `start`, `serve`, …; pick another from the dropdown).
- **Python**: a `.venv` if there is none, the requirements installed *into it*
  (never into your system Python), then Django, FastAPI, Flask, Streamlit, the
  entry file, or any script written to be run. Notebooks open in JupyterLab.
- **Rust, Go, Swift, Deno, Ruby/Rails, Java (Gradle, Maven), Flutter, Make,
  Docker Compose, Xcode**, and static sites (a root or `public/` `index.html`).
- A `frontend/` + `backend/` layout runs both side by side. A missing `.env` is
  copied from `.env.example` (never overwritten).

**What gets fixed, and what does not.** Every failure is labelled with who has
to act, and the label is honest:

| | Examples |
|---|---|
| **Fixed automatically**, retried, nothing asked of you | a busy port; dependencies never installed; an npm peer-dependency conflict; a missing Python module; old version pins that no longer install (retried with current versions, `requirements.txt` untouched); a broken virtualenv (moved aside, rebuilt); a script that is not executable; Docker not running; a database the app needs that is *already installed* (started from the project's compose file or Homebrew) |
| **One click** | a missing tool Run can install with Homebrew, or Apple's Command Line Tools |
| **An agent**, if you allow it | anything else in the code. *Let an agent fix it and re-run* hands the log to a Comms chat; when the agent finishes, Run starts the project again by itself, up to three times, and stops the moment it works. Tick *If it fails, let an agent fix it* and this happens without the click. |
| **Needs you** | only what nobody else can know or decide: a secret value (an API key), installing a database that is not installed yet |

**When Run fails and you can't see why**, `npm run doctor` lists what Run
would do for every watched project and what it already sees wrong; `npm run
doctor -- --try` runs each one (as Run would, without opening anything) and
writes `~/ground-control-run-report.md` with each failure's diagnosis and the
end of its log, secrets masked. It also says if your installed app is running
older code than the repository.

Each cure is tried at most once per run. A run keeps going when you leave the
page; Stop takes down the whole process tree; quitting Ground Control stops every
run; a `kill -9`ed server stops what it left behind on its next start. Every Run
route is loopback-only, the folder comes from the scan, and a request can only
pick *which* detected command to use or which tool from a fixed table to
install, never supply a command.

## Terminal: a command box on every project

Each card has a terminal button in its corner. Click it and a small console
opens on the card: type a command, press Enter, and its output streams in
underneath. The project page has the same console as a full-width panel under
Run, and the two share one log, so a command started on the card is still
there when you open the project.

- Commands run in the project's folder through your login shell, the same as
  a new Terminal tab. A `cd` carries over to the next command; the label above
  the output shows where you are, and clicking it goes back to the project
  folder. Environment variables do not carry over: each command is its own
  process.
- While a command runs, what you type goes to it, so a `[y/N]` prompt can be
  answered from here. Ctrl-C or Stop ends it. Up and down arrows walk back
  through earlier commands for that project; Ctrl-L clears.
- **Pop out** opens a real Terminal window in the same folder, for anything
  interactive (an editor, a REPL, `git rebase -i`) or a long session.
  Option-clicking the card's terminal button pops out directly, and the project
  page has a Terminal button next to Open.

This is the one route that runs a command somebody typed rather than one read
from the project's files, so it is guarded more tightly than the rest: loopback
callers only, a Host header that names this machine (so a site that rebinds its
DNS to 127.0.0.1 is still refused), a local Origin, and JSON bodies only (which a
cross-site page cannot send without a CORS preflight this server never answers).

## Comms: talking to a project

Every project page has a chat. Type a message and an agent starts in that
project's folder: it reads the code, answers, and if you ask it to, changes
things and runs commands there. Replies stream in a sentence at a time, with a
compact strip of what it actually did (`Read agents.js`, `npm test`) between
them, and a Stop control the whole time it is working.

Two ways in. **A new chat** is a session Ground Control owns. **Continuing a
session** picks one of the sessions the Agents panel already lists and carries
its whole history into the chat: that one is a *fork*, always, so a session open
in a terminal right now cannot be corrupted by two processes writing one
transcript. You are talking to a copy that knows everything the original knows.

There is no way to type into a running agent: a live `claude` process has no
inbox. Continuing a session is the closest honest thing, and the panel says so.

A chat's process is spawned into its own process group, so stopping it also
reaches whatever its `Bash` calls left behind. That means it does not die with
the server for free: the shutdown hook reaps it on a quit, a Ctrl+C, or an app
force-quit (the app's watchdog sends SIGTERM, which the hook catches). A
`kill -9` on the server gets past all of that, so the pid of a running turn is
written down, and the next start finds that agent, checks it really is the one
it thinks it is, stops it, and tells you the turn's agent had kept working
rather than pretending it simply stopped.

**A chat agent can edit files and run commands.** It runs with permissions
bypassed, because headless mode has no terminal to answer a permission prompt
in. So: every chat route refuses anyone who is not on this machine, the agent's
folder comes from the scan rather than from the request, one turn runs at a
time (three across the app, 20 minutes each), every child is killable and dies
with the server, and the sentence saying all of this sits under the box you
type into. Closing a chat forgets Ground Control's record of it and touches
nothing under `~/.claude`.

## Reclaim: clearing out the dead ones

Flags folders that never really started or were long abandoned, scored on
*meaningful* content: the ignore list is applied first, so a 341 MB folder that
is 99% virtualenv is correctly seen as five real files.

**Nothing is ever permanently deleted.** Removal moves the folder to the macOS
Trash, so anything can be dragged back out. There is no `rm -rf` in this codebase
and no permanent-delete option.

Removal is refused outright (not warned about) when a folder has uncommitted
changes, unpushed commits, commits but no remote at all (the folder is the only
copy), stashed work, unmerged branches, more than 40 meaningful files or 20 MB,
activity in the last 30 days, a coding agent currently running in it, or if it is
Ground Control itself. Confirming requires typing the project name; there is no bulk
delete and no keyboard shortcut. Every removal is logged to
`.forge/reclaim-log.jsonl` before the move.

## Tests

```bash
npm test          # 205 tests, ~20s, no dependencies
```

Node's built-in runner: no framework, nothing to install. The suite is
weighted toward the things that would be expensive to get wrong rather than
toward coverage percentage:

- **Reclaim's blockers**, since it is the only destructive feature. Uncommitted
  changes, unpushed commits, a repo with no remote at all, substantial content,
  recent activity, and a running agent each get a fixture proving removal is
  refused.
- **Path traversal** on every file-reading route, asserting both the refusal and
  that `/etc/passwd` never appears in a response body.
- **Secret redaction**: a fixture repo containing a `.env`, a `creds.py` and a
  `.pem` is briefed, and the test fails if the secret value appears anywhere in
  the brief. The brief is handed to a model, so this one matters.
- **The source list**: that a folder added outside the root is scanned and
  path-confined exactly like one inside it, that project ids stay stable when a
  folder is added after them, that the same folder reached two ways yields one
  card, that removal leaves the folder on disk untouched, and that the list
  survives a restart.
- **That continuing a session always forks it.** A chat that resumed a session
  in place would let two processes append to one transcript, and the loser of
  that race loses work. The test asserts `--fork-session` is in the argv, that
  later turns resume the fork rather than the original, and that a chat agent is
  never handed a folder beyond the project it was opened on.
- **Forge's coverage gate**: that the coverage map accounts for every file of
  a fixture repository exactly once and stays bounded on a sprawling one, that
  a skipped part is detected, that a core part named in a single table row
  does not count as taught, and, against a fake `claude` CLI, that a skipped
  part is asked for again in bounded rounds, that a part never supplied ships
  named at the top of the page and listed from facts, and that a missing minor
  part is listed rather than dropped.
- **Forge's teaching gate**: that a core part with no trade-off, no connection
  or no question for the learner fails, that an invented identifier or path
  fails grounding while an alternative inside a decision card does not, that
  malformed or markup-laden rubric JSON is handled without ever reaching the
  page, and, against the fake CLI, that a failing part is repaired and
  re-measured in bounded rounds, that a rubric failure is re-reviewed, that a
  part still failing ships with the shortfall named, that remote references and
  a missing title are fixed without the model, that an unusable answer, a
  failed CLI run and a usage limit all still end with a document, and that a
  stylesheet is never core.
- **Regressions from real bugs**: a root README losing to a nested `CLAUDE.md`;
  `#StockPortfolio` with no space leaking in as a blurb; virtualenv bulk counting
  as meaningful content; and a live agent process being reported as *working*
  when its transcript had not been written in 23 hours.

Every fixture is built in the OS temp directory. `test/helpers.js` refuses to
return a root outside `tmp`, so no test can point at real projects.

## Layout

```
server.js               HTTP, static files, SSE, path-traversal defense
lib/sources.js          the watched-folder registry, detection, browse, picker
lib/scan.js             one walk per project: files, sizes, languages, TODOs, mtimes
lib/git.js              branch, commits, dirty state, 90-day activity
lib/docs.js             doc discovery, classification, featured pick, blurb
lib/util.js             relative time, formatting, slugs
lib/brief.js            the deterministic repo brief Forge writes from
lib/generate.js         the `claude` subprocess, streaming, output validation
lib/teaching.js         the teaching checks and the rubric review's prompt and parser
lib/jobs.js             generation job registry
lib/house-style.js      art direction + the authoring prompt
lib/artifact-*.js       the deterministic artifact and its components
lib/agents.js           running-agent detection, transcript tails
lib/editors.js          editor detection and launching
lib/comms.js            per-project chats: the `claude` turn, streaming, the registry
lib/runner.js           Run: detecting how to start a project, running it, troubleshooting
lib/autofix.js          Run's agent loop: a chat fixes the project, then Run re-runs it
lib/shell.js            the command box: a typed command, its output, the folder it is in
lib/reclaim.js          candidate scoring, safety blockers, trash
public/js/app.js        routing, grid, detail, reader, every feature's UI
public/js/markdown.js   from-scratch markdown renderer + highlighting
public/css/             app.css (shell + tokens), doc.css (document typography)
app/GroundControl.swift        the macOS application shell (AppKit + WKWebView)
build-app.sh            compiles and assembles GroundControl.app
test/                   the suite (node --test), fixtures confined to tmp
CONTRACT*.md            the specs the build agents worked against
```

## Notes

- A full scan of 19 projects takes ~0.55s, including agent detection. Results are
  cached 5s; `?fresh=1` forces a rescan.
- Everything renders untrusted input. Markdown is escaped rather than passed
  through, `javascript:` and `data:` URLs are rejected, and every path is checked
  three ways (syntactically, after `path.resolve`, and after `fs.realpath`) so a
  symlink pointing out of the folder returns 403.
- One broken project cannot fail a scan.
- Ground Control is read-only over your projects except where you ask otherwise:
  saving a generated artifact and moving a folder to Trash are both explicitly
  confirmed, a **Comms chat is a full agent** that edits files and runs
  commands in the one project you opened it on, and **Run** executes the
  project's own commands there (installing into `node_modules` or `.venv`, and
  copying `.env.example` when there is no `.env`), every step listed before you
  press the button. Everything else, scanning,
  Forge, Reclaim's scoring, the Workbench, only reads. Adding and removing
  watched folders writes only to `~/.ground-control/sources.json`, and chats
  are indexed in `~/.ground-control/comms.json`.

## API

`GET /api/projects` · `GET /api/project/:id` · `GET /api/doc` · `GET /api/raw` ·
`GET /api/stream` · `GET/POST /api/forge/*` · `GET /api/editors` ·
`POST /api/open` · `GET /api/agents[/:id]` · `GET /api/reclaim[/:id]` ·
`POST /api/reclaim/:id/trash` · `GET/POST/DELETE /api/comms/*` ·
`GET /api/run/:id[/plan|/stream|/tail]` · `POST /api/run/:id/{start,stop,input,agent}` ·
`GET /api/shell/:id[/stream]` · `POST /api/shell/:id/{run,input,stop,clear,home,popout}` ·
`GET/POST /api/sources` ·
`DELETE /api/sources/:id` · `POST /api/sources/{inspect,locate,reorder}` ·
`GET /api/browse` · `POST /api/pick-folder`

Shapes are documented in the `CONTRACT*.md` files.

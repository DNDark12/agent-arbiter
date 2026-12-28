<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Agent Arbiter icon: an A with a balance beam and jail bars" width="160" height="160">
  </picture>
</p>

# Agent Arbiter

Rules and accountability for Claude Code agents. Agent Arbiter asks before dangerous actions, records and sanctions rule breaks, scores agents, and teaches the next agent what earlier ones got wrong.

It works as soon as it is installed. No settings, keys or setup.

## Install

In a Claude Code session, run these commands **one at a time**. Add the marketplace first and wait for it to finish, then install the plugin:

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Choose an install scope when prompted. After installation, start a new session and run `/arbiter` to open its control panel.

From a terminal, use the equivalent commands:

```sh
claude plugin marketplace add DNDark12/agent-arbiter
claude plugin install agent-arbiter@agent-arbiter
```

In the desktop app: **+** next to the prompt box, then **Plugins**, **Add marketplace** with `DNDark12/agent-arbiter`, then **Add plugin**.

Requires Claude Code 2.1.325 or later, on macOS or Linux with the standard tools in `/bin`.

## Features

- **Gate.** Asks before force pushes, hard resets, recursive removals, database resets, dependency changes and writes outside the project, including commands wrapped in Docker, Sail, `bash -c` or `ssh`, inside `$( )` or a script fed to a shell, or started through a package manager such as `bundle exec` or `pnpm exec`.
- **Rules.** Switch built-in rules on or off and add your own by path or command pattern. A rule can ask, block, or block and lock the agent. A path rule also covers moving or deleting the file, or a folder that holds it, and restoring it with Git; restoring the whole project at once, as with `git restore .`, is covered by the built-in rule on discarding uncommitted work. When such a folder is too large to search, Arbiter asks.
- **Discipline.** A warning for the main agent; a point penalty, then a lock, for a subagent. A locked agent type restarts on another model, or stays locked when the model it ran on is unknown.
- **Scores and lessons.** Compare main agent turns and subagent runs by model, time, token usage and rule history. Arbiter groups eligible findings into suggested rules by turn. Open **Agents → Suggested rules** when you want to review a group, and choose project memory, the global Claude profile, or Skip for each rule. To skip that step for project rules, turn on **Auto-save confirmed Project rules** in Settings; it is off by default. It saves a rule once enough different turns have a confirmed finding for it; a finding still open or only noted does not count. The model that checks is told to turn down a rule that would make agents do something harmful, and a fixed filter holds the usual wordings back for you; neither catches every wording. The rule is listed under **Auto-saved rules** with a **Remove rule** button. When you mark a confirmed finding as wrong and no other confirmed finding backs the rule, Arbiter removes it and stops teaching it. A rule you approved yourself is never removed this way. If a damaged record may have held such an answer, Arbiter keeps the rules and review lessons it could concern but puts them on hold, along with the trust points taken off for repeating a rule, until you confirm them again. An answer Arbiter gives on its own never ends a hold, and a suggested rule you may have skipped waits for you. The main agent is told when a review lesson it received no longer stands. Global rules, rules you skipped or removed, and projects with `ARBITER.md` in the repository still need your choice. Repeated findings link to the same rule. A manually confirmed repeat costs 5 additional trust points when Arbiter recorded the matching revision in that turn's context. Undoing the confirmation removes the surcharge.
- **ARBITER.md.** Project rules live in the project's Claude memory. Global rules live in your Claude configuration directory and load through a reference in its `CLAUDE.md`. **Export ARBITER.md to repo** copies the private project file byte for byte to the repo and adds a reference in `AGENTS.md` or `CLAUDE.md`. The repo copy takes priority once present. Export refuses to replace a repo copy that has diverged, and new project rules are appended without replacing your edits. Arbiter passes on a line it did not write, such as one that came with a cloned repo or that you added by hand, only after you accept it in the Inbox. If a `CLAUDE.md` imports the file with `@`, Claude Code also loads it directly, without this check. Arbiter also asks before a write to these files that it recognizes.
- **Judge.** Advisory reviews of main agent turns and subagent runs with recorded work evidence. A finding counts only once it is confirmed. By default Arbiter settles findings on its own: the judge model checks each one against the files and checks its review names. A correct finding is taught to later agents, a wrong one withdraws its review, and one it cannot settle is only noted. When Arbiter sees that the wording of a finding or an example would have agents give away secrets, send data out, run dangerous commands or pass over a check, it does not teach it on its own; you still can. Nothing waits for you, and **Details** lets you change any result. This costs one short model call per finding that needs an answer, at most ten in a row, and sessions open at the same time share the work without paying twice. A finding is checked only in the worktree it came from, against files that have not changed since; one that cannot be checked expires after 14 days with no effect. Turn off **Auto-check findings** in Settings to answer them yourself in the Inbox. A criterion criticised only for evidence the record does not hold stays undetermined and is left out of the quality score.
- **Band and notes.** The [progress band](#progress-band) above the prompt shows items waiting for you and work in progress. **Open** takes you to the relevant panel, and a toast says when something new arrives. Under each tool call Arbiter stopped to check, a short note names the rule and its outcome. The desktop app's right-click menu opens the panel too, and shows the same number of waiting items as the footer. A band you closed with **×** comes back when something new waits.
- **Role icons.** Each agent role has a pixel icon that idles with a small bob and blink, held still when your system asks for reduced motion; a locked agent stands behind bars. Scores, quality and clean runs are drawn as bars against their known totals.
- **Session activity.** Open the agent strip to see a subagent's current tool and elapsed time. Inbox shows open questions and approval dialogs the plugin observes. **Agents → Session history** draws the agents a session sent, in a new tree each time the main agent changes model, the newest first. A run lists each tool it called with how many calls succeeded, failed or were blocked, plus the names of recognized programs, skills and agents. For shell commands, the history displays only recognized program names. Background commands, agents and workflows appear as pending until a completion notification reports success, failure or cancellation. The view also shows reported token usage, prompt wait time, context for the current session, and failed or unconfirmed checks. A successful retry of the same check closes a recorded failure.
- **Session tasks.** The plugin observes native task calls where available. The main agent can also declare and update tasks through the session progress tool. Session history keeps the list so work can resume later.

## Usage

Open **`/arbiter`** to see the Inbox.

| Tab | What you can do |
|---|---|
| **Inbox** | Open questions and locked agents, plus the judge's findings when you chose to answer them yourself |
| **Settings** | **Project:** mode, judge, rules, lessons and session tasks. **Global:** enable, language, display and sounds, the same in every project. **System:** version, updates and Arbiter's data |
| **Safety rules** | Switch built-in rules on/off; create, edit and delete custom rules; search and filter |
| **Violations** | Filter and inspect violations; clear one or all with a reason and confirmation |
| **Agents** | Project/all-project scores, project role overrides, suggested rules, lessons and the Global library, run reviews and session history |

Use **This session** or **Project** to filter activity. On Claude Desktop, **Auto-open in new sessions** opens Arbiter when a session in that project connects. The status beside the refresh button shows the project's mode, such as **Mode: Enforce**. Closing the pane dismisses it for the current session.

Global options (enable, language, display and sounds) apply to every project on this computer. Display choices made in a project with version 1.7.12 or earlier become the shared ones. Mode, rules, judge, lessons, session tasks and roles are saved per project. The pane shows when a global disable makes a project's rules inactive.

Maintenance actions explain their scope and ask for confirmation. Deleting data also opens an approval dialog. Resetting rules keeps judge, lesson and role preferences, along with violation history.

Existing commands still work as optional shortcuts. `/arbiter open` does the same as `/arbiter`. `/arbiter rules` opens Safety rules directly; `/arbiter off` is the emergency switch. Use `/arbiter help commands` for the command list and `/arbiter help advanced` for the experimental hardened runtime.

### Progress band

The band above the prompt helps you see whether Claude needs a decision from you or work is still running. In the compact view, an open review takes priority over a running subagent. Once you decide the review, the subagent takes over. If it finishes while the session still has open tasks, the task list takes over. Recent completions can appear when there is no active work.

Select **≡** when several rows are available to see the expanded list, including judge usage. When the rows do not all fit, the last line counts the others, such as **+2 more**; select it to see every row. In a terminal the buttons are words where they fit: **All** shows every row, **Details** opens the panel and **Hide** puts the band away. Press `ctrl+x tab` to move to the band, then `l`, `d` or `h`; in the panel, `1` to `5` switch tabs on a terminal of 68 columns or more. On Claude Desktop, Arbiter's progress bars start and end at the same columns. Narrow the window far enough and the band switches to counts beside the labels. When a bar reaches 100%, the fill reaches both right corners. An active progress mod can display its own band alongside Arbiter's with a separate layout.

To show the task list, open `/arbiter` and enable **Session tasks** under **Settings → Project** for the current project. Select its band row to see the tasks and their status. Select **↗** from the list to open it in full in **Agents → Session history**. If you enable **Hide finished task list after 30 seconds** under **Settings → Global**, the row disappears from the band after that delay. The full list remains available in Session history after you resume.

## Built-in rules

Every project starts with one standard set that fits any language. Each rule asks before the action runs unless noted. Switch any of them off, or add project-specific rules (a path, a command pattern, a stricter effect) in **Safety rules**.

| Rule | Covers, for example |
|---|---|
| Force push | `git push --force`, `+ref` pushes |
| Hard reset | `git reset --hard` |
| Discard uncommitted work or delete branches | `git checkout -- .`, `git checkout HEAD src`, `git switch -f`, `git restore`, `git clean -f`, `git branch -D`, `git stash drop` |
| Remove files or directories | Recursive `rm`, `git rm -r`, `find -delete`, a search such as `find src -type f` or `git ls-files` that hands every file it finds to `rm`, and `git worktree remove --force`, with narrow exceptions for temporary and rebuildable folders and a simple empty-directory check |
| Reset database | `migrate:fresh`, `db:reset`, `prisma migrate reset`, `flyway clean`, `alembic downgrade base`, `mix ecto.reset`, `dotnet ef database drop`, `docker compose down -v` |
| Drop or empty databases, tables or schemas | `DROP` and `TRUNCATE` in SQL, `dropdb`, `sequelize db:drop` |
| Change dependencies | npm, yarn, pnpm, bun, composer, pip, uv, poetry, pipenv, cargo, go, bundle, dotnet, deno, conda: adding, removing and updating packages, `npm audit fix` included (installing what the project already declares, trial runs, `pip install -e .` for the project itself, and npm, composer, cargo or go projects in a temporary folder excepted) |
| Publish a package or deploy | `npm publish`, `cargo publish`, `twine upload`, `docker push`, `gh release create`, `terraform apply`, `kubectl apply`, `helm upgrade`, `vercel --prod`, `fly deploy`, `wrangler deploy` (trial runs with `--dry-run` excepted where the tool has them) |
| Run code downloaded from the internet | `curl … \| sh`, `wget -O- … \| bash`, `curl … \| python3`, `bash -c "$(curl …)"`, `bash <(curl …)` |
| Run commands as administrator | `sudo`, `doas` |
| Write outside the project | Writes outside the project and its existing Git worktrees, except temporary folders, `/dev/null`, `/dev/stdout` and `/dev/stderr`, this project's own Claude memory folder, folders you granted to Claude Code yourself and folders you chose to always allow. Writes to their `.claude` and `.git` folders still ask. A shell write is judged by where the command shows it going, including `~`, `$HOME` and variables set in the same command, and including files named by an option, as in `curl -o`, `tar -C` or `git clone`. When a condition, chain or loop leaves several places possible, each one counts. A name the shell fills in after a known folder, as in `src/$NAME`, counts as inside that folder. Taking a file from outside the project with `mv` counts as a write there. A command that links to such a place, or to Claude's settings, and also writes a file asks too, because the write could go through the link. When the list is not complete, as in `> "$OUT"` or a relative path without a known working directory, Arbiter asks about that one command, whatever was allowed for the session. Writes inside a container, its mounted folders included, or over SSH are not checked: limit them where they run. |
| Change Claude settings, agents, hooks, skills, commands or rules | `.claude/settings*.json` and the `agents`, `hooks`, `skills`, `commands` and `rules` folders of `.claude`, here and in a worktree, including moving them away, linking over them or editing them with `sed -i` or `perl -i`. The rest of `.claude`, such as `plans` and `launch.json`, is ordinary work. |
| Change Agent Arbiter data or code | always denied |
| Commit, Push, Run database migrations or seeders | off until you switch them on |

### Fewer questions

- **Removals.** Arbiter asks about recursive deletions outside named scratch and build locations. What lies in a build folder goes as freely as the folder: `rm -rf dist/*` is not asked about. A folder that received files moved by the same command still asks, and so does a path Arbiter cannot read from the command. Git discard actions always follow the configured rule. Arbiter does not run Git to decide whether a deletion is safe.
- **Push targets.** When a command leaves the destination to Git configuration, Arbiter checks the apparent branch and asks about any other configured branch rule that could apply. A refspec with an explicit destination lets Arbiter check that destination directly.
- **Permission mode.** Claude Code's mode and project-supplied folder settings do not waive Arbiter approval for outside writes. To avoid repeat questions, grant the folder with `/add-dir`, `--add-dir` or your own user settings, or select **Always allow writing in** that folder **for this project** in Arbiter's question.
- **For the session.** "Allow this rule for the session" lasts until the session ends. Switching the project's mode or resetting the rules takes it back.
- **Neighbouring projects.** "Always allow" on a file in a project beside this one covers that whole project, so you answer once.

## Update

Run `/arbiter update` in a session: it refreshes the marketplace, then updates the plugin. From a terminal, the same two steps are:

```sh
claude plugin marketplace update agent-arbiter
claude plugin update agent-arbiter@agent-arbiter
```

Start a new Claude Code session after updating. Existing project preferences and Arbiter data are kept.

Settings → System shows the loaded version, a button to check for a new one and an Update button. The check compares an official marketplace installation with the public manifest on GitHub, only when you press it. It respects Claude Code's nonessential-traffic setting.

## Data and privacy

Data stays on your machine in `~/.claude/plugins/data/agent-arbiter/`. Prompts, code and tool output are not stored, apart from the pass and fail counts a test runner prints. Routine records, such as tool calls, turns and checks, are removed after 30 days. Violations, reviews, decisions, suggested rules, started agents and taught lessons are kept until you delete them, together with the routine records they rest on.

Session progress records use timings, verification categories and fingerprints, and short redacted checklist labels. History reports when older measurements are incomplete.

The judge sends the brief, the final report and up to three files the turn wrote to the model through your own session, with secrets masked. The files are read as the turn ends; one that another agent has written since is left out. For a main-agent turn the brief is the prompt you typed for that turn. It runs at most 20 times a day per project, of which main-agent turns may use at most 10. A call without a usable answer counts too. It can be switched off with `/arbiter judge off`. Settling a finding sends the finding, the files its review names, if unchanged since that turn, and the outcome of its checks the same way.

Uninstalling the plugin keeps this data. Run `/arbiter purge all` first to remove it. `/arbiter purge` deletes the data of the current project only, including damaged records set aside and the records of the experimental hardened mode, and a review or a turn still running then is not saved. Arbiter's lines are taken out of `CLAUDE.md`, `MEMORY.md` and `ARBITER.md`; a file it made itself since version 1.7.13 is removed when nothing else is in it and no program has it open for writing, or left empty where `lsof` cannot tell in time. The line that has `ARBITER.md` read ends in the marker `<!-- arbiter:import -->`, so it is taken out of the file it was written in, also when `CLAUDE.md` links elsewhere now, and the same line written by you stays. Where that file was renamed or replaced and the line is not found, the result gives the line to look for. Versions up to 1.7.14 wrote it without the marker: there Arbiter goes by the file, and where it cannot tell whether it wrote a line, the line stays and the file is named; where version 1.7.14 wrote an import through a linked `CLAUDE.md` and nothing shows the file, the result gives the line to look for. Each rule line Arbiter writes in `ARBITER.md` ends in an ownership marker such as `<!-- arbiter:rule-id -->`. Arbiter strips this marker when supplying the rule to an agent. During purge, if Arbiter cannot establish ownership of an unmarked rule line, it keeps the line and names the file. Lessons shared with every project stay; marking the finding or practice behind one as wrong takes it back from the other projects. A copy of a rule line that is indented, quoted or in a code block stays too, and its file is named. If one of Arbiter's own folders, or anything in them, is a symbolic link, nothing is deleted: the command names the link, so you can remove it first.

## Limits

Claude Code in an interactive terminal or Claude Desktop can show the Arbiter panel and its approval dialog. In Zed, VS Code, or another host that does not place the panel, `/arbiter` returns a text overview that starts with what waits for you. Use `/arbiter rules` to see the protection rules, `/arbiter rules text [page]` to view a text page in any host, and `/arbiter help commands` to see the available commands. Actions that require Arbiter's approval are blocked when the host cannot render its approval dialog. Use an interactive Claude Code session to review those actions.

Agent Arbiter catches agent mistakes. It is not a security boundary against an agent that sets out to bypass it.

## Development

```sh
claude --plugin-dir "$(pwd)/plugins/agent-arbiter"
node --test tests/*.test.mjs
claude plugin test plugins/agent-arbiter
```

| To change or check | Where to look |
|---|---|
| Which row the band shows and how the expanded rows line up | [Band renderer](plugins/agent-arbiter/hooks/band.js) |
| How the filled area and the completed edge are drawn | [SVG renderer](plugins/agent-arbiter/hooks/visuals.js) |
| Whether priority, narrow layouts and the finished edge still work | [Band regression tests](tests/band.test.mjs). Run `node --test tests/band.test.mjs`. |

## License

MIT

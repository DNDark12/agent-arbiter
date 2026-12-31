<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Agent Arbiter logo" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[Tiếng Việt](README.vi.md)

Agent Arbiter runs a small court inside Claude Code. You write the law, and Arbiter is the judge.

An agent has to ask you before it deletes a folder or force-pushes. Finished work gets a score. A helper agent that breaks the law loses points, and if it does it again in the same run, it goes to jail for 7 days.

[![Tests](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml)

[Install](#install) · [Use the panel](#usage) · [Features](#features) · [Protection rules](#built-in-rules) · [Update](#update) · [Data and privacy](#data-and-privacy)

![Agent Arbiter's panel and an expanded list of agents with animated progress in Claude Desktop](.github/assets/arbiter-claude-desktop-en.gif)

*The Arbiter panel and expanded agent progress list in Claude Desktop.*

## How the court works

| Stage | How it works |
|---|---|
| **Law** | Arbiter comes with rules for actions that are hard to undo, such as deleting a folder, dropping a database, force-pushing or deploying. You can add your own for any file, folder or command. |
| **Trial** | When an agent finishes, Arbiter looks at the original request, the changed files and the test results, then scores the work. |
| **Sentence** | A helper agent loses points the first time it breaks a rule. If it does it again in the same run, it goes to jail, which means it is locked for 7 days. |
| **Case law** | Confirmed mistakes are saved as lessons to remind later agents. |
| **Pardon** | You can clear a penalty and let an agent out at any time. |

The activity log stays on your machine. Reviews are on by default and send parts of the work to a model through Claude Code. To turn them off, run `/arbiter judge off`. See [what work reviews send](#what-work-reviews-send).

## Install

Use Claude Code 2.1.325 or later on macOS or Linux. Editing an existing rule file such as `ARBITER.md` requires 2.1.333 or later. The panel in Claude Desktop needs a newer version and is tested on 2.1.352 and later. A standard system installation already has the tools Arbiter needs. Use your existing Claude Code sign-in.

Open Claude Code and run these two commands in order.

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Choose where to enable the plugin when prompted. Start a new session and run `/arbiter`.

<details>
<summary>Install from a terminal or Claude Desktop</summary>

In a terminal, run these two commands.

```sh
claude plugin marketplace add DNDark12/agent-arbiter
claude plugin install agent-arbiter@agent-arbiter
```

In Claude Desktop, open **Code → Plugins**. Choose **Add marketplace**, enter `DNDark12/agent-arbiter`, then choose **Add plugin** for Agent Arbiter.

</details>

To try it, ask Claude to delete a folder you no longer need. The approval dialog looks like this:

![Agent Arbiter's panel and a folder deletion waiting for approval in the Claude Code terminal](.github/assets/arbiter-terminal.png)

## Usage

Run `/arbiter` to open the panel. In Claude Desktop, the panel opens as soon as you type `/arbiter` in the message box, even while Claude is working, and nothing is sent to the chat. To run another command, keep typing, for example `/arbiter off`, and send it.

In editors such as VS Code or Zed, it shows a text overview when there is no place for the panel. If you run `/arbiter` while Desktop is still connecting to the session, Claude can keep the request and show the panel once it connects. Arbiter blocks actions that need approval if the editor cannot show the approval dialog. Use Claude Desktop or an interactive Claude Code terminal to review those actions.

| Tab | What you can do |
|---|---|
| **Inbox** | See what needs your attention, including open questions and reviews waiting for a decision. |
| **Safety rules** | Turn built-in rules on or off and add rules for particular files, folders or commands. |
| **Agents** | See scores, work history, reviews and suggested rules. |
| **Violations** | See which rules were broken and lift penalties when appropriate. |
| **Settings** | Choose how the plugin works for this project or across projects, change the language, and manage updates and data. |

Use **This session** or **Project** to choose how much activity to show. In Claude Desktop, **Auto-open in new sessions** opens the panel for new sessions in that project. Switch between English and Vietnamese in **Settings → Global**.

### Modes

Choose a mode under **Settings → Project**.

| Mode | What happens |
|---|---|
| **Enforce** (default) | Applies your rules and records violations. |
| **Observe** | Records activity without applying your rules. Reviews still run and send data to a model. To turn them off, run `/arbiter judge off`. |
| **Off** | Turns Arbiter off for the current project. |

### Commands

| Command | What it does |
|---|---|
| `/arbiter` | Opens the panel or shows the text overview. |
| `/arbiter rules` | Opens the protection rules. |
| `/arbiter rules text [page]` | Lists rules as text. Omit the page number to start at page 1. |
| `/arbiter mode observe` | Switches this project to Observe. Use `/arbiter mode enforce` to turn enforcement back on. |
| `/arbiter docket [all]` | Lists the newest violations; `all` lists every one. |
| `/arbiter findings [page]` | Lists run reviews, newest first. A page number shows older ones. |
| `/arbiter reconsider` | Reopens refusals in the current project and session. Arbiter asks again when the agent retries a matching action. |
| `/arbiter off` | Turns Arbiter off for this project. |
| `/arbiter update` | Updates the plugin from its marketplace. |
| `/arbiter help commands` | Lists the text commands. |

## Features

### Progress band

The bar above the message box shows agent progress and background commands. Run `/arbiter status` for a summary of project activity and record health.

On Claude Desktop, the footer gives space to approvals first, followed by blocked agents, other waiting items, the current mode, and the token rate. Desktop truncates the end of the row when space is tight. Lower-priority items can appear as soon as an earlier item clears. Select approvals or other waiting items to open Inbox, or blocked agents to see active violations. Select the mode to open Project Settings or the token rate to open Global Settings. When Desktop restores an idle conversation, the footer appears once Claude starts its Code session.

In the opened Agent and Session tasks lists, rows slide when work starts or finishes. New rows and the list height move together, including when Claude creates several tasks at once. On Desktop, creating tasks also opens a collapsed Session tasks list. Either list slides open and closed, and pressing it again on the way turns it back. Session tasks show active work first, followed by failures, pending work, and finished work.

Press **×** to hide the band, or **Show progress band** in `/arbiter` to bring it back. To see Claude’s task list, enable **Session tasks** in **Settings → Project**.

### Session history

Open **Agents → Session history** to see which agents Claude used and which tools each one called. History shows how many calls succeeded, failed or were blocked, and whether background work finished, failed or was stopped. For shell commands, it shows recognized program names in place of the full command line. The newest runs appear first.

The check history shows tests, linting, type checks and builds. When a check runs inside a longer command, the exit code belongs to the whole line. If every part was joined with `&&` and the line succeeded, the check is shown as **Passed**. Otherwise History shows the numbers a test runner printed, and marks the tests as passed only when nothing else in the output contradicts them. A check that came last takes the result of the whole line. For linting, type checks and builds, History reads the closing words of tools it knows, such as ESLint or TypeScript, and leaves the result unknown when another command in the line may have printed them. Checks of the same kind that left no result share one row.

Each run is named by the title of its task, with the agent type beside it. Arbiter stores that title but not the full instructions or the agent's answer, which you can read in Claude Code itself.

### Reviews and lessons

When an agent finishes, Arbiter reviews the work and points out problems. It only does so when there is evidence to check, such as changed files or test results.

By default, Arbiter checks each finding again. Correct findings are saved as lessons and wrong ones are withdrawn. If it can't decide, it only records the finding. You can change the result under **Details**.

To decide findings yourself, turn off **Auto-check findings** and open the **Inbox**. This setting does not affect approval for risky actions.

Later agents of the same type or role receive these lessons when they start. The main agent receives its own in each new session. Under **Agents → Lessons and library**, you can also share a lesson with your other projects.

Under **Agents → Suggested rules**, you can keep a suggestion for the current project, share it across projects, or skip it. **Auto-save confirmed Project rules** is off by default. When it is on, Arbiter saves a project rule after the same issue is confirmed in several runs. If the repository has an `ARBITER.md`, new rules still wait for your approval.

<details>
<summary>Where rules and lessons are kept</summary>

Project rules are kept with the project's Claude memory. Shared rules are kept in the local Claude profile. When you export `ARBITER.md` to the repository, that copy takes priority. Arbiter adds new rules alongside your existing text and leaves the repository copy in place if the two copies have diverged.

If you mark a finding as wrong, Arbiter withdraws a rule it saved automatically when no other confirmed finding supports it. Rules you approved yourself stay until you remove them.

</details>

### Scores and penalties

An agent breaks the law when it tries something you have blocked. For a helper agent, trying again after you said no also counts. Stopping to ask for approval is fine.

| Offense | Penalty |
|---|---|
| The main agent breaks a rule | A warning, but no jail. |
| A helper agent breaks a rule for the first time in a run | It loses points from its trust score. |
| It breaks a rule again in the same run after Arbiter returned an earlier warning, or breaks one you set to **Block and lock agent** | It loses more points and goes to jail for 7 days. |

While an agent is locked, new agents of that type run on another model. They can't start if every model is already locked, or if Arbiter can't tell which model the locked agent used. To pardon an agent, clear its penalty in the **Violations** tab.

**Agents → Scores and roles** shows the trust score next to a quality score, which comes from reviews. A low quality score does not lead to a penalty.

## Built-in rules

Arbiter normally asks before Claude runs the actions below.

| Action | Examples |
|---|---|
| Discard local Git work or overwrite shared history | Hard reset, forced push, deleting a branch locally or on the remote, or restoring a file with uncommitted edits. |
| Delete files or folders | Deleting a folder and its contents, or deleting files found by a search command. |
| Reset or empty a database | Recreating tables or dropping a database. |
| Change project dependencies | Adding, removing or updating packages with tools such as npm or pip. |
| Publish or deploy | Publishing a package, creating a release or deploying an application. |
| Run downloaded code or use administrator privileges | Running a script downloaded from the internet, or using `sudo`. |
| Write outside the project or change Claude's configuration | Writing to a separate project or changing Claude's settings, skills or rules. |

The plugin blocks ordinary attempts to modify its own files and data. Rules for regular Git commits, ordinary pushes and database migrations are optional. Turn them on if you want approval for those actions.

### Customize protection

In **Safety rules**, choose which rules to enable. Add your own rule for a file, a folder or a command. A custom rule can ask for approval, block an action, or block it and temporarily lock the helper agent that tried it. Paths in a rule match in any letter case and count from the project or repository root; `~/` and `$HOME/` stand for your home folder. `*` and `**` are the only wildcards: write one rule per path where a shell would take `{a,b}` or `?`. A rule against deleting a folder also covers what is in it. A rule about writing covers a folder's contents when it ends in `/**`. The **Violations** tab explains what happened and lets you lift a penalty.

If a particular folder is part of your normal work, choose **Always allow writing in … for this project** in the approval dialog. **Allow this rule for the session** lasts until the session ends, the project mode changes, you change that rule, or you reset the rules.

For Claude configuration and other protected files, session approval applies only to the individual files shown. When a directory or search determines which protected files are affected, approval applies to that call. A formatter run over the project, such as `prettier --write .`, and a patch Git makes from the repository itself, such as `git diff | git apply -R`, are asked about only when one of your own rules covers a file they may change. For other patches, including the mails `git am` applies, Arbiter reads which files they change and asks when it cannot.

<details>
<summary>Common exceptions and limits for commands</summary>

- Common temporary and build folders have fewer prompts. A removal can still need approval if the command moves files there first or Arbiter cannot determine the paths.
- Installing packages already listed by the project and supported preview runs with `--dry-run` usually proceed without a prompt.
- With your own rule for pushes to a branch, Arbiter asks about a push whose destination it cannot determine, for example when Git's configuration sends branches to another name or when an earlier step in the same command, such as a script, may switch branches.
- A rule for tags, such as `refs/tags/prod-*`, is checked against the tags in the repository when a command pushes all of them. Arbiter does not look at which tags the remote already has.
- The plugin checks the paths it can read from a command. It may ask when the destination is unclear, even if you previously allowed the rule for the session.
- Use permissions on the target system for writes made inside containers or over SSH. Arbiter inspects recognizable commands but cannot determine where those remote writes land.

</details>

## Update

Run `/arbiter update` in Claude Code, or run these two commands in a terminal.

```sh
claude plugin marketplace update agent-arbiter
claude plugin update agent-arbiter@agent-arbiter
```

Start a new session to load the updated version. The update keeps your rules, preferences and activity records. Check the version in **Settings → System**.

## Data and privacy

Arbiter stores its records on your machine in `~/.claude/plugins/data/agent-arbiter/`. The local records contain summaries, such as tool outcomes, test counts and timestamps. Arbiter's activity log omits full prompts, source code and command output.

Routine records are normally removed after 30 days. Violations, reviews, decisions and lessons are kept until you delete them, along with the records that support them.

### What work reviews send

Reviews use a model through your own Claude Code session. Each one sends:

- An excerpt of the task given to the agent. For the main agent, that is your message.
- An excerpt of the agent's final report.
- The list of tool calls with their targets and results, plus any violations.
- Excerpts from up to three files the agent wrote.

When Arbiter checks a finding again, it also sends the recorded check results and excerpts from the files of that run that haven't changed since.

Arbiter skips common secret files such as `.env` and masks the secrets it recognizes, such as passwords and tokens.

A project can use up to 20 run reviews in 24 hours, with up to 10 for the main agent. Turn off reviews for the project with `/arbiter judge off`.

### Remove Arbiter data

Uninstalling the plugin keeps its data. To remove it, use **Settings → System** or one of these commands. Both ask for confirmation.

| Command | What it removes |
|---|---|
| `/arbiter purge` | The current project's Arbiter data. Shared lessons stay available to other projects. If Arbiter or its reviews are off here, they stay off. |
| `/arbiter purge all` | Arbiter data for the projects found before deletion starts, including shared lessons. Projects where Arbiter or its reviews are off stay that way. Projects that appear during deletion keep their data. |

During cleanup, Arbiter keeps lines you wrote in files such as `CLAUDE.md`, `MEMORY.md` and `ARBITER.md`. If it cannot tell who wrote a line, it leaves it in place and names the file for you to review.

## Limits

Arbiter helps catch mistakes when it can see the operation. Keep Claude Code's permissions and your operating system's access controls in place. They are still needed when an agent tries to work around a rule or a tool can act beyond Arbiter's view.

## Development

From the repository root, load the local copy to try it, or run the checks below.

```sh
claude --plugin-dir "$(pwd)/plugins/agent-arbiter"
```

```sh
npm test
claude plugin test plugins/agent-arbiter
claude plugin validate plugins/agent-arbiter
claude plugin validate .
```

See the [plugin source](plugins/agent-arbiter/hooks), the [Node tests](tests) or [report an issue](https://github.com/DNDark12/agent-arbiter/issues).

## License

[MIT](LICENSE)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="plugins/agent-arbiter/icon-dark.png">
    <img src="plugins/agent-arbiter/icon-light.png" alt="Agent Arbiter logo" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[Tiếng Việt](README.vi.md)

**Agent Arbiter is a small court for the agents in Claude Code.** You set the law. Arbiter acts as the judge: it watches agents work, stops actions that break the rules, scores the results and hands out penalties when needed. The plugin is free.

- **Law.** Risky actions such as deleting a folder, resetting a database, force-pushing or deploying wait for your approval. You can add your own rules for files, folders and commands.
- **Trial.** Arbiter compares finished work with the changed files and test results, then scores it. It also double-checks its own findings, so you don't have to go through them one by one.
- **Sentence.** A helper agent loses points the first time it breaks a rule. If it does so again in the same run, it goes to jail, which means it is locked for 7 days.
- **Case law.** Broken rules and confirmed mistakes become lessons, so later agents know what to avoid.
- **Pardon.** You have the final say and can clear a penalty at any time.

Activity records stay on your machine. Reviews run through your own Claude Code session, skip common secret files such as `.env`, and mask the secrets Arbiter recognizes. You can turn reviews off.

[![Tests](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/DNDark12/agent-arbiter/actions/workflows/test.yml)

[Install](#install) · [Use the panel](#usage) · [Features](#features) · [Protection rules](#built-in-rules) · [Update](#update) · [Data and privacy](#data-and-privacy)

![Agent Arbiter's panel and an expanded list of agents with animated progress in Claude Desktop](.github/assets/arbiter-claude-desktop-en.gif)

*The Arbiter panel and expanded agent progress list in Claude Desktop.*

## Install

Use Claude Code 2.1.325 or later on macOS or Linux. The panel in Claude Desktop needs a newer version and is tested on 2.1.352 and later. A standard system installation already has the tools Arbiter needs. Use your existing Claude Code sign-in.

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

## Usage

Run `/arbiter` to open the panel. In Claude Desktop, the panel opens as soon as you type `/arbiter` in the message box, even while Claude is working, and nothing is sent to the chat. To run another command, keep typing, for example `/arbiter off`, and send it.

In editors such as Zed, it shows a text overview when there is no place for the panel. Arbiter blocks actions that need approval if the editor cannot show the approval dialog. Use Claude Desktop or an interactive Claude Code terminal to review those actions.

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
| **Observe** | Records activity so you can review it before turning on enforcement. |
| **Off** | Turns Arbiter off for the current project. |

### Commands

| Command | What it does |
|---|---|
| `/arbiter` | Opens the panel or shows the text overview. |
| `/arbiter rules` | Opens the protection rules. |
| `/arbiter rules text [page]` | Lists rules as text. Omit the page number to start at page 1. |
| `/arbiter mode observe` | Switches this project to Observe. Use `/arbiter mode enforce` to turn enforcement back on. |
| `/arbiter off` | Turns Arbiter off for this project. |
| `/arbiter update` | Updates the plugin from its marketplace. |
| `/arbiter help commands` | Lists the text commands. |

## Features

### Progress band

The status bar above the message box shows what needs your attention and what is still running. Open its list to see more items. Each agent appears with the title of the task it was given. Each background shell command appears with its description and running time, and disappears after Claude reports that it finished, failed or was stopped.

Turn on **Session tasks** in **Settings → Project** to also show a task list. The list stays available in **Session history** after the run ends.

### Session history

Open **Agents → Session history** to see which agents Claude used and which tools each one called. History shows how many calls succeeded, failed or were blocked, and whether background work finished, failed or was stopped. For shell commands, it shows recognized program names in place of the full command line. The newest runs appear first.

Each run is named by the title of its task, with the agent type beside it. Arbiter stores that title but not the full instructions or the agent's answer, which you can read in Claude Code itself.

### Reviews and lessons

Arbiter can review finished work when there is evidence to check, such as file changes or test results. The review points out what may need attention.

By default, Arbiter then checks each finding again. A correct finding becomes a lesson, a wrong one is withdrawn, and one it cannot settle is only noted. Use **Details** to change any answer. To decide findings yourself in the Inbox, turn off **Auto-check findings**. This setting only covers reviews. Risky actions still wait for your approval.

Later agents of the same type or role receive these lessons when they start. The main agent receives its own in each new session. Under **Agents → Lessons and library**, you can also share a lesson with your other projects.

Under **Agents → Suggested rules**, you can keep a suggestion for the current project, share it across projects, or skip it. **Auto-save confirmed Project rules** is off by default. If enabled, it saves a project rule after the same issue is confirmed in several runs.

<details>
<summary>Where rules and lessons are kept</summary>

Project rules are kept with the project's Claude memory. Shared rules are kept in the local Claude profile. When you export `ARBITER.md` to the repository, that copy takes priority. Arbiter adds new rules alongside your existing text and leaves the repository copy in place if the two copies have diverged.

If you mark a finding as wrong, Arbiter withdraws a rule it saved automatically when no other confirmed finding supports it. Rules you approved yourself stay until you remove them.

</details>

### Scores and penalties

An agent breaks a rule when it tries something you blocked. For a helper agent, trying again after you said no counts too. Asking for approval is not an offense. The penalty depends on who broke the rule and how often.

| What happened | Penalty |
|---|---|
| The main agent breaks a rule | A warning. The main agent is never locked. |
| A helper agent breaks a rule for the first time in a run | It loses points from its trust score. |
| It breaks a rule again in the same run, or breaks one you set to **Block and lock agent** | Jail: it loses more points and is locked for 7 days. |

While an agent is in jail, new agents of that type run on another model. To let it out early, clear the penalty in the **Violations** tab.

**Agents → Scores and roles** shows the trust score next to a quality score, which comes from reviews. Poor quality lowers that score but never leads to a penalty.

## Built-in rules

Arbiter normally asks first for the actions below. For example, it can pause before Claude deletes a folder and show you which path the command affects.

![Agent Arbiter's panel and a folder deletion waiting for approval in the Claude Code terminal](.github/assets/arbiter-terminal.png)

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

In **Safety rules**, choose which rules to enable. Add your own rule for a file, a folder or a command. A custom rule can ask for approval, block an action, or block it and temporarily lock the helper agent that tried it. Paths in a rule match in any letter case and count from the project or repository root; `~/` and `$HOME/` stand for your home folder. The **Violations** tab explains what happened and lets you lift a penalty.

If a particular folder is part of your normal work, choose **Always allow writing in … for this project** in the approval dialog. **Allow this rule for the session** lasts until the session ends, the project mode changes, you change that rule, or you reset the rules.

<details>
<summary>Common exceptions and limits for commands</summary>

- Common temporary and build folders have fewer prompts. A removal can still need approval if the command moves files there first or Arbiter cannot determine the paths.
- Installing packages already listed by the project and supported preview runs with `--dry-run` usually proceed without a prompt.
- With your own rule for pushes to a branch, Arbiter asks about a push whose destination it cannot determine, for example when Git's configuration sends branches to another name or when an earlier step in the same command, such as a script, may switch branches.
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

When reviews are enabled, Arbiter uses the model through your Claude Code session. It masks secrets before sending a brief, the final report and up to three files the run wrote. For the main agent, the brief includes the prompt you sent. Checking a finding can also send the relevant unchanged files and check results.

A project can use up to 20 run reviews in 24 hours, with up to 10 for the main agent. Turn off reviews for the project with `/arbiter judge off`.

### Remove Arbiter data

Uninstalling the plugin keeps its data. To remove it, use **Settings → System** or one of these commands. Both ask for confirmation.

| Command | What it removes |
|---|---|
| `/arbiter purge` | The current project's Arbiter data. Shared lessons stay available to other projects. |
| `/arbiter purge all` | Arbiter data for all projects on this machine, including shared lessons. |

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

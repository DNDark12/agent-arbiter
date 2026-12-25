<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="icon-dark.png">
    <img src="icon-light.png" alt="Agent Arbiter icon: an A with a balance beam and jail bars" width="160" height="160">
  </picture>
</p>

# Agent Arbiter

A Claude Code mod that sets rules for agents and holds them to those rules. It works on install: no settings, keys or setup.

In a Claude Code session, add the marketplace first. Wait for it to finish, then install the plugin:

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Run each command separately and choose an install scope when prompted. Start a new session after installation, then run `/arbiter` to open its control panel.

From a terminal:

```sh
claude plugin marketplace add DNDark12/agent-arbiter
claude plugin install agent-arbiter@agent-arbiter
```

- Asks before destructive or irreversible actions, including commands wrapped in Docker, Sail, `bash -c`, `$( )`, `ssh`, `xargs`, `find -exec`, `bundle exec` or `pnpm exec`.
- `/arbiter` opens one control panel: Inbox, Settings, Safety rules, Violations and Agents. Change enable/language, mode, judge and lessons; manage rules, clear violations, set agent roles, share lessons and decide review findings without typing commands or IDs.
- Built-in rules only switch on/off; custom rules have full create/read/update/delete, with ask, block, or block and lock the agent. A path rule also covers restoring the file with Git; restoring the whole project at once, as with `git restore .`, is covered by the built-in rule on discarding uncommitted work.
- Maintenance and deletion show their scope and require confirmation; ordinary changes persist immediately.
- Records violations: a warning for the main agent; a point penalty, then a lock, for a subagent. A locked agent type restarts on another model.
- Reports main agent turns and subagent runs by model, with usage, duration, and quality grouped by role and difficulty. Totals can include all local projects.
- Reviews eligible main turns and subagent runs with work evidence. The judge is advisory: a finding counts only once it is confirmed. By default the judge model checks each finding again and settles it, so nothing waits for you; you can change any result, or turn this off in Settings to answer findings yourself. A rule Arbiter saved on its own goes when its last confirmed finding is marked wrong; a rule you approved stays until you remove it. A criterion criticised only for evidence the record does not hold stays undetermined and is left out of the quality score.
- The band above the prompt shows when a session needs your decision or has work in progress. Select **≡** when several rows are available to see them together, and **+N more** when they do not all fit. On Claude Desktop, Arbiter's progress bars line up and fill the right edge at 100%. [Progress band guide](https://github.com/DNDark12/agent-arbiter#progress-band)
- Select the **Session tasks** row in the band to see its tasks. Select **↗** from the list to open it in full in Session history.

Prompts, code and tool output are not stored, apart from the pass and fail counts a test runner prints. This mod catches agent mistakes; it is not a security boundary.

Update from a terminal:

```sh
claude plugin marketplace update agent-arbiter
claude plugin update agent-arbiter@agent-arbiter
```

Start a new session after updating. Existing data and project preferences are retained. `/arbiter rules` and the older commands remain optional shortcuts; `/arbiter off` is the emergency switch. See `/arbiter help advanced` for experimental hardened-runtime commands.

Source: https://github.com/DNDark12/agent-arbiter

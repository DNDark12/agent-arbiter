<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="icon-dark.png">
    <img src="icon-light.png" alt="Agent Arbiter logo" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[Full guide](https://github.com/DNDark12/agent-arbiter#readme) · [Hướng dẫn tiếng Việt](https://github.com/DNDark12/agent-arbiter/blob/main/README.vi.md)

Agent Arbiter is a free Claude Code plugin that asks before risky actions, such as deleting a folder or resetting a database. Use it to set rules for your project, see what Claude is working on and review finished tasks.

## Get started

Use Claude Code 2.1.325 or later on macOS or Linux. The panel in Claude Desktop needs a newer version and is tested on 2.1.352 and later. In a Claude Code session, run these commands one at a time.

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Start a new session and run `/arbiter`. Use **Inbox** to see what needs a decision and **Safety rules** to choose what Claude must ask about. On an editor that displays a text overview, use Claude Desktop or an interactive terminal for the full panel and approval dialogs.

## Update and settings

Run `/arbiter update` and start a new session to load the update. Use **Settings** to switch between English and Vietnamese, review your project options or manage data stored by Arbiter.

The activity log stays on your machine. When work reviews are enabled, Arbiter sends limited parts of a finished run through your Claude Code session for review. See the [data and privacy guide](https://github.com/DNDark12/agent-arbiter#data-and-privacy) for what is stored or sent.

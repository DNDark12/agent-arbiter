<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="icon-dark.png">
    <img src="icon-light.png" alt="Agent Arbiter logo" width="128" height="128">
  </picture>
</p>

# Agent Arbiter

[Full guide](https://github.com/DNDark12/agent-arbiter#readme) · [Hướng dẫn tiếng Việt](https://github.com/DNDark12/agent-arbiter/blob/main/README.vi.md)

Agent Arbiter runs a small court inside Claude Code. You write the law, and Arbiter is the judge.

An agent has to ask you before it deletes a folder or force-pushes. Finished work gets a score, and confirmed mistakes become lessons for later agents. A helper agent that breaks the law loses points, and if it does it again in the same run, it goes to jail: it is locked for 7 days. You can pardon it at any time.

## Get started

Use Claude Code 2.1.325 or later on macOS or Linux. The panel in Claude Desktop needs a newer version and is tested on 2.1.352 and later. Open Claude Code and run these two commands in order.

```text
/plugin marketplace add DNDark12/agent-arbiter
/plugin install agent-arbiter@agent-arbiter
```

Start a new session and run `/arbiter`. Use **Inbox** to see what needs a decision and **Safety rules** to choose what Claude must ask about. On an editor that displays a text overview, use Claude Desktop or an interactive terminal for the full panel and approval dialogs.

## Update and settings

Run `/arbiter update` and start a new session to load the update. Use **Settings** to switch between English and Vietnamese, review your project options or manage data stored by Arbiter.

The activity log stays on your machine. When work reviews are enabled, Arbiter sends limited parts of a finished run through your Claude Code session for review. See the [data and privacy guide](https://github.com/DNDark12/agent-arbiter#data-and-privacy) for what is stored or sent.

# Agent sessions and role permissions

Kettu should run the same collaboration tasks from a desktop session, a terminal, or an
external coding agent. A session started in the desktop host must be visible there, including
its output and approval requests. The daemon owns separate data and sessions.

## Entry points

- Inside Kettu, use the session MCP tools. Keep the parent identity, the dispatch depth
  limit, permission inheritance and completion reports. Read the reply after the report.
- Outside Kettu, use `kettu agent`. Connect to the desktop by default. Select the daemon
  explicitly to avoid handing a prompt to the wrong host. The client needs no MCP server
  registration, bridge process or external MCP switch.
- Share host-side session operations and role resolution. Give the CLI a local, authenticated
  interface with a fixed set of operations. Never expose the window RPC port or allow the
  client to supply its own caller identity. Keep credentials out of stdout and logs.

## Command contract

The commands below describe the target interface. Existing daemon commands such as
`kettu run` and `kettu logs` keep their meaning.

```sh
kettu agent providers --json
kettu agent roles --json
kettu agent run --role reviewer --prompt-file review.md --wait --json
kettu agent run --agent codex --mode workspace-write --prompt "Run the unit tests" --no-wait --json
kettu agent ls --json
kettu agent inspect ID --json
kettu agent send ID --prompt-file follow-up.md --no-wait --json
kettu agent wait ID --timeout 540 --json
kettu agent result ID --json
kettu agent logs ID --json
kettu agent stop ID --json
kettu agent archive ID --json
```

Use a full session ID for follow-ups. A wait must refer to the submitted turn, including
queued work. An idle gap or an earlier reply cannot establish success. Distinguish completion,
failure, approval required, cancellation and timeout. Timing out leaves the session running.
Keep diagnostics separate from machine-readable output. A result returns the final answer
without mixing in prompts, tool calls or reasoning.

The desktop owner can inspect, steer and stop CLI sessions. CLI clients can read ordinary
visible sessions and manage CLI-created sessions on the selected host. Changes to other
sessions require a separate owner grant. Deny them while no such grant exists. Preserve
existing private session boundaries and keep external MCP ownership separate.

## Roles

Store user roles under `marketplace/roles` in the host data directory. The file stem identifies
the role. For example, `reviewer.md` can contain the following definition.

```markdown
---
name: Reviewer
description: Review the current changes for regressions
agent: codex
mode: read-only
---

Inspect the changes without editing files. Give a reproduction path and evidence for each finding.
```

Keep existing role instructions, model and effort suggestions, and required skills and MCP
servers. A session takes a snapshot of the instructions. Configuration sync can copy the
Markdown file through the commands-roles domain. Pairing alone does not install roles.

1. Resolve the role on the execution host. Explicit choices override role defaults. Missing
   fields keep existing inheritance and agent defaults. Do not change remembered preferences.
2. Accept native permission modes and supported Kettu aliases. Apply the caller's permission
   ceiling and the execution host's limits before delivering the prompt. Report the requested
   and effective mode when they differ. Reject unsupported modes. Never substitute an approval
   prompt for an explicit request for native read-only operation.
3. Use the same rules for desktop, local and paired session tools, and CLI starts. Validate
   again on the host, including when a role comes from a plugin. Do not assume Pi has managed
   permission modes enabled. Mode selection alone cannot isolate every external tool.

## Verification and rollout

Check a desktop start and follow-up, a daemon start with the same project path, and rejection
of unauthorized writes to a manually created session. Test an invalid credential and an unknown
operation. Exercise an unavailable role mode, an explicit override, a lower parent ceiling,
and a paired host with different model IDs. Verify that a second turn cannot return the first
answer, and that a permission request and a timeout leave the session recoverable.

Migrate the multi-agent skill to the internal tools and external CLI after these flows work.
Keep machine-specific model selection in the skill until role selection covers it. Workflow
labels, idempotent retries, schema validation and migration of automation scripts are follow-up
work. Retire Paseo after those callers are verified.

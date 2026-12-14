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

Use a CLI and host built from the same revision. After `pnpm build`, substitute
`node out/daemon/main.cjs` for `kettu` in the examples. For an unpackaged desktop, set
`KETTU_USER_DATA` to its data directory in both processes. Pass `--daemon` on every command
for the headless host. Existing daemon commands such as `kettu run` and `kettu logs` keep
their meaning. The project defaults to the current directory.

```sh
kettu agent providers --json
kettu agent roles --json
kettu agent run --role reviewer --prompt-file review.md --wait --json
kettu agent run --agent codex --mode workspace-write --prompt "Run the unit tests" --no-wait --json
kettu agent ls --json
kettu agent inspect ID --json
kettu agent send ID --prompt-file follow-up.md --no-wait --json
kettu agent wait ID --turn TURN --timeout 540 --json
kettu agent result ID --turn TURN --json
kettu agent logs ID --json
kettu agent stop ID --json
kettu agent archive ID --json
```

Use the full `id` and opaque `turn` returned by `run` or `send`. Both commands submit and
return by default. Add `--wait` to receive the outcome in one invocation. Supplying `--turn`
keeps a wait or result tied to that submission even if another message is queued. Omit it
to read the latest state. A completed turn returns `last_reply` without the prompt or tool log.
Waiting exits with 0 on completion, 1 on failure, cancellation or blocked delivery, 4 for an
approval and 124 on timeout. A timeout leaves the session running. Handle an approval in Kettu
and wait again. When a preceding failure pauses a queued submission, `status: blocked` and
`queued: true` mean the prompt is retained. Resume the queue and wait using the same turn ID.

The desktop owner can inspect, steer and stop CLI sessions. CLI clients can read ordinary
visible sessions and manage CLI-created sessions on the selected host. All clients of the
same OS account that can read the private connection file share this authority. The endpoint
uses a local Unix socket or Windows named pipe. Its credential rotates on host startup.
There is no grant UI for controlling other sessions yet. The CLI denies those writes,
including writes to sessions created through external MCP. Archive a CLI parent in the desktop
app if it has a sub-session created outside the CLI. This protects the entire sub-session tree.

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
   A workflow step's role can narrow its task permission policy. On a paired host, a legacy
   sender's automatic mode supplies the baseline for the role.
2. A role can narrow the baseline permission level. Accept supported native modes and Kettu
   aliases such as `ask`, `accept-edits`, `auto` and `full-access`. Apply the caller's permission
   ceiling and the execution host's limits before delivering the prompt. Report the requested
   and effective mode when they differ. Reject unsupported modes. Never substitute an approval
   prompt for an explicit request for native read-only operation.
3. Use the same rules for desktop, local and paired session tools, and CLI starts. Validate
   again on the host, including when a role comes from a plugin. Do not assume Pi has managed
   permission modes enabled. Mode selection alone cannot isolate every external tool.
   Only Codex and DeepSeek support the strict `read-only` request here. Roles cannot
   select unranked permission modes or be used for Bot work dispatch.
   When delegating a role from a session, update the paired host to a version that
   advertises role permission support. The tool refuses the role on older hosts.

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

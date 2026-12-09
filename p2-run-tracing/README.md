# P2: see one request across services (ABCA)

```bash
npm install          # from the repo root
npm test             # every workspace; P2 alone has 43 tests, no AWS account needed
npm run demo -w p2-run-tracing   # the "wrong answer at 3:10 pm yesterday" walk-through
```

## 1. The question

A user says: "the agent gave a wrong answer at 3:10 pm yesterday." Find out why.
- What would you record on each hop so the full path can be rebuilt?
- What do the repos already provide, and what is missing?
- How would you replay a failed run safely?

The full written answer is in Update 2. This folder is the code part: the pieces ABCA is missing, built and tested.

## 2. The decision

ABCA (commit `681770d5`) already has strong building blocks:
- the `TaskEventsTable` progress events;
- `bgagent watch`;
- the `--trace` dumps to S3;
- a `bgagent replay` bundle.

Six gaps stop it answering the 3:10 pm question. Each one is closed here:

| Gap in ABCA today | Evidence | Closed by |
|---|---|---|
| The trace starts inside the agent. Lambda X-Ray is off, orchestrator events have no `trace_id`, and the AgentCore payload carries no trace context. | `cdk/src/stacks/agent.ts:1036-1038`, `cdk/src/handlers/shared/orchestrator.ts:281`, `cdk/src/handlers/shared/strategies/agentcore-strategy.ts:57-64` | `trace-context.ts`, `pipeline.ts` |
| `prompt_version` hashes the label `'system_prompt_v1'`, not the prompt text | `cdk/src/handlers/shared/prompt-version.ts:34-44` vs `orchestrator.ts:650-651` | `versions.ts` |
| No model id, agent image or git SHA on the task | `orchestrator.ts:861` (model only in the payload) | `pipeline.ts` (task row) |
| Memory keeps provenance on write and drops it on read, so nobody can say which memory steered a run | `agent/src/memory.py:130-138` vs `cdk/src/handlers/shared/memory.ts:47-52` | `memory-provenance.ts` |
| Full inputs only with `--trace`, chosen before the run. A tripped event-writer breaker is not visible on the task. | `agent/src/progress_writer.py` | `recorder.ts` |
| `bgagent replay` only reads; nothing re-runs a task | `cli/src/commands/replay.ts` | `replay.ts` |

**The rules the code follows:**
- **One id from the edge to the end.** The API creates a W3C `traceparent`, and every async payload carries it as `trace_context`. A hop that receives none starts a new trace **and warns**.
- **Hashes in events, bodies in a store.** Each event keeps `{sha256, bytes, pointer}`. The body goes under `s3://traces/<user_id>/...`, the same owner prefix ABCA's `--trace` uses.
- **Versions are content hashes.**
- **Telemetry fails open, and says so.** The task still finishes, and the task row gets `telemetry_incomplete: true`.
- **Replay can only call the model.** It is never given a GitHub client, a memory store, a fan-out client or the real tools.

## 3. Files

| File | What it does | ABCA file it stands in for |
|---|---|---|
| `src/trace-context.ts` | Parse and format `traceparent`; continue a trace or start one and warn | `create-task-core.ts`, `EventCorrelation` (`orchestrator.ts:281`), `agentcore-strategy.ts`, `agent/src/server.py:451` |
| `src/recorder.ts` | One record per hop, bodies to the store, circuit breaker after 3 failures (same threshold as ABCA), `incomplete` flag | `agent/src/progress_writer.py`, `emitTaskEvent` (`orchestrator.ts:314`) |
| `src/versions.ts` | `labelPromptVersion` (ABCA's behaviour today), `contentPromptVersion` (the fix), tool-list hash | `cdk/src/handlers/shared/prompt-version.ts` |
| `src/memory-provenance.ts` | `loadMemoryContextToday` (strings only, like ABCA) vs `loadMemoryWithProvenance` (ids, source task, hash check) | `cdk/src/handlers/shared/memory.ts` `loadMemoryContext` |
| `src/render.ts` | Builds the prompt from its parts. Shared by the run and the replay. | `context-hydration.ts`, `agent/src/prompt_builder.py` |
| `src/pipeline.ts` | A small ABCA: `submitTask` → `orchestrate` → `runAgent`, JSON payloads between stages, 11 hops recorded | `create-task-core.ts`, `orchestrate-task.ts`, `pipeline.py`, `runner.py`, `post_hooks.py`, `memory.py`, `fanout-task-events.ts` |
| `src/find-run.ts` | "3:10 pm yesterday, Asia/Kolkata" → UTC window → the user's runs, closest first | the task list behind `bgagent list` |
| `src/replay.ts` | Level 1 `timeline`, level 2 `rerender`, levels 3-4 `replay`, `RecordedTools`, `canReplay` | `bgagent replay` (`get-task-replay.ts`), extended from read to re-run |
| `src/ports.ts`, `src/fakes.ts` | One interface per AWS piece, with in-memory fakes | DynamoDB, S3, AgentCore Memory, Bedrock, GitHub, Slack |

## 4. Data shapes

**One hop record** (a `TaskEventsTable` row, extended):
```jsonc
{
  "trace_id": "0af7…319c", "span_id": "b7ad…3331", "parent_span_id": "…",
  "task_id": "task-…", "user_id": "user-priya", "repo": "acme/payments-api",
  "hop": "hydration", "at": "2026-12-08T09:40:02.100Z",
  "ids": { "memory_record_ids": "mem-0001" },
  "inputs": { "user_prompt": { "sha256": "9acc…", "bytes": 131, "pointer": "s3://traces/user-priya/task-…/…/user_prompt" } },
  "details": { "memory_used": [{ "record_id": "mem-0001", "source_task_id": "task-0412", "content_sha256": "…", "written_at": "2026-06-01T08:00:00Z" }] },
  "versions": { "prompt_version": "904919c79576", "model_id": "…", "agent_image_digest": "sha256:…", "git_sha": "681770d5" },
  "cost": { "input_tokens": 160, "output_tokens": 20, "cost_usd": 0.0024 },
  "replay_of": "task-…"   // only on replay records
}
```

**New fields on the task row:** `trace_id`, `prompt_version` (content hash), `prompt_version_label` (ABCA's, for comparison), `model_id`, `agent_image_digest`, `git_sha`, `telemetry_incomplete`.

**Replay report:** `level` (3 or 4), `change`, `runs`, `reproduced`, `outcomes[]` (`reproduced | different | budget | max_turns | diverged`), `answers[]`, `cost_cap_usd`, `diverged` (the tool call that left the recording).

## 5. Tests (43)

| File | Proves |
|---|---|
| `trace.test.ts` | One `trace_id` on all 11 hops and on the task row; the spans form one tree (the tool call hangs under its model turn); **dropping `trace_context` at the AgentCore hop, as ABCA does today, splits the trace and logs a warning**; a client `traceparent` is continued; 6 malformed headers are rejected |
| `versions.test.ts` | **ABCA's label hash does not change when the prompt text does**; the content hash changes on one character; two runs with different prompts are told apart; model id, image and git SHA are on the task row; the tool-list hash ignores order but not content |
| `memory.test.ts` | Today's read returns bare strings; the hydration record lists record ids and source task; a record whose text no longer matches its hash is excluded and reported; this run's memory write carries its task id |
| `recorder.test.ts` | Event store down for the whole run → the task completes, the user is notified, `telemetry_incomplete: true`, the breaker trips once; 2 failures do not trip it; bodies sit under the owner prefix and the prompt text never appears in an event |
| `replay-rerender.test.ts` | The timeline lists every hop with the memory source; the rebuilt prompt matches its recorded hash; a body changed after the run is detected and blocks the replay; a run with missing bodies cannot be re-run |
| `replay-safety.test.ts` | Replaying a run that opened a PR, wrote memory and notified → **zero** PRs, memory writes, notifications or tool calls; a recorded `write_file` writes nothing; **an unrecorded tool call stops the replay instead of calling the real tool**; only the owner or an operator can replay; the cost cap stops a run |
| `replay-rate.test.ts` | Stale memory → wrong 5 of 5; the same run without that record → wrong 0 of 5; sampling noise shows as 4 of 5; a model swap is recorded |
| `find-run.test.ts` | 3:10 pm IST yesterday = 09:40 UTC and finds the run; reading it as UTC misses it; a long run spanning the window is found; other users' runs are never returned; "yesterday" is the user's yesterday; daylight saving |

**Checked by breaking the code.** Each change below was made on purpose, and the named tests failed:

| Change | Result |
|---|---|
| The orchestrator drops `trace_context` | 2 tests fail |
| Skip the memory hash check | 1 fails |
| Ignore `dropMemoryRecordIds` | 1 fails |
| Let `RecordedTools` serve unrecorded calls | 1 fails |

## 6. What can go wrong, and what is not covered

- **The model is a fake.** `ScriptedCodingModel` is deterministic and has a deliberate flaw: it trusts memory over code. Real models vary, which is why replay reports a rate over N runs instead of yes or no.
- **One tool call per turn.** This keeps the fakes simple. Real Claude turns can request several tools; `RecordedTools` already matches on (name, input hash) in recorded order, so parallel calls would need ordering by tool-use id.
- **Not built:**
  - Lambda X-Ray itself (an account-level setting);
  - redaction of secrets before bodies are stored;
  - retention (S3 lifecycle);
  - Cedar policy checks inside a replay. The design says hard-deny still applies and approval gates auto-deny.
- **Clock skew across services.** The trace is ordered by parent links, not wall-clock time. Records here use one clock.
- **Diverging replays.** A counterfactual that makes the model call a tool it never called before cannot be completed from the recording. It stops with `diverged`. That is the safe answer, and it tells the investigator that a live sandbox run is needed.

## 7. Mapping to ABCA (commit `681770d5`)

Plugging this in means one adapter per port, plus these edits:
1. `createTaskCore`: create the trace and store `trace_id` on the task.
2. `EventCorrelation` and `emitTaskEvent`: add `trace_id`.
3. `agentcore-strategy.ts`: put `trace_context` in the invoke payload.
4. `server.py`: extract it before `propagate_correlation_context`.
5. `loadMemoryContext`: return ids and metadata, and add them to `hydration_complete`.
6. The agent: compute `prompt_version` from the rendered prompt, and write `model_id`, `agent_image_digest` and `git_sha` in the terminal task write (`task_state.py`).
7. `ReplayBundle`: add the new fields.
8. A new `bgagent replay --rerun [--drop-memory <id>]` that runs `replay()` in a sandbox with read-only credentials.

## 8. What I verified myself

<!-- Fill in before sending: only what you opened or ran yourself. -->

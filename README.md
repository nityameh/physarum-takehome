# Physarum take-home: agent platforms and background coding agents

Standalone implementations and write-ups for the Physarum final-round take-home.
The two platforms studied are:

- **ABCA**, background coding agents on AWS: [aws-samples/sample-autonomous-cloud-coding-agents](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents), read at commit `681770d5`.
- **Agentic platform**: [aws-samples/sample-agentic-platform](https://github.com/aws-samples/sample-agentic-platform/tree/d94cc2fe58f530e47a1c51e032fa30f269690198), pinned at `d94cc2fe`.

Nothing here modifies those repositories. Each folder is a standalone implementation of one answer. Its README maps every file to the ABCA or agentic-platform file it would plug into.

## Index

| Question | Folder | Kind | Pull request |
|---|---|---|---|
| U1, U2, U3: understand the platforms | `update-1-understand/` | Write-up | _added with Update 1_ |
| **E1: run tasks one after another, with dependencies** | [`e1-task-dependencies/`](e1-task-dependencies/) | Code + 63 tests + demo | _see PRs_ |
| E5: ask a human before a risky action | `e5-human-approval/` | Code + tests | _planned_ |
| D2: quality gates for human and agent code | `d2-quality-gates/` | Code + tests | _planned_ |
| J1: judge the AI's dependency design | `j1-judge-dependency-design/` | Code + tests | _planned_ |
| J3 + reflection | `update-3-judge/` | Write-up | _planned_ |

## How to review

Each code folder has a README with the same sections, in this order:

1. The question
2. The decision
3. Where it plugs in (files and interfaces)
4. Data and API shapes
5. Tests
6. What can go wrong
7. Mapping to ABCA
8. What I verified myself

Each pull request description follows the same order: summary, why this design, the three files to read first, tests, and what I verified myself.

## Run everything

```bash
npm install
npm test
```

You need Node 22 or later. You don't need an AWS account: external systems sit behind small interfaces, with in-memory implementations for tests.

# Update 1: understand the platforms (U1, U2, U3)

Written answers to the three "Understand" questions. No code changes.

| File | Question | Repo and commit |
|---|---|---|
| [`update-1.pdf`](update-1.pdf) | **Short version of all three answers.** Start here. | Both |
| [`u1-abca-coding-task.md`](u1-abca-coding-task.md) | U1: follow one background coding task from submission to PR | ABCA `681770d5` |
| [`u2-chat-message.md`](u2-chat-message.md) | U2: follow one chat message ("summarise what we discussed yesterday") end to end | Agentic platform `d94cc2fe` |
| [`u3-shared-platform.md`](u3-shared-platform.md) | U3: bring coding agents and chat agents onto one platform | Both |

The PDF is the condensed answer. The three Markdown files are the detailed versions. They include exact file and line references, the tests I ran, and a "What I verified myself" section with the places where AI tools were wrong.

## Read the claims against the code

- ABCA: [aws-samples/sample-autonomous-cloud-coding-agents @ `681770d5`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/tree/681770d5095e21c805d9678d94a9b2ccdc8b8e03)
- Agentic platform: [aws-samples/sample-agentic-platform @ `d94cc2fe`](https://github.com/aws-samples/sample-agentic-platform/tree/d94cc2fe58f530e47a1c51e032fa30f269690198)

`file:N` in the answers means line N of that file at the pinned commit.

## Demo tests mentioned in the answers

U1 and U2 refer to demo tests I ran locally against the unmodified repos: the concurrent idempotency race (U1, finding F1) and the nine `agentic_chat` memory tests (U2, section 7). They are not in this repo yet.

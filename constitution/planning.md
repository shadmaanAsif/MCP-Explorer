# Planning phases and stages

Read this when writing or changing the roadmap, or planning a new stage. The goal is a plan a reader can follow in a minute: what we are building, how to tell it works, and what comes in which order.

## Hierarchy

| Level | What it is | Size |
|---|---|---|
| **Phase** | A goal you can demonstrate | 3–6 stages |
| **Stage** | One git branch with a branch doc | 3–6 steps |
| **Step** | One commit, or one small PR | a sitting or two |

Numbering: stages keep one global number (Stage 9). Steps are `stage.step` (9.1, 9.2). Phases are numbered 1, 2, 3. Branch numbers are a separate global counter (`NN-…`), and a planning branch takes a number too.

## Every phase has the same five parts

1. **Goal** — one sentence.
2. **You can do this when it's done** — something a person can try, not a feature list.
3. **Stages** — a table: stage, branch, what you learn, numbered steps.
4. **Done when** — a check that can be run.
5. **Out of scope** — what is deliberately left for later.

## Every stage plan (`docs/plans/stage-N-<name>.md`) has

Goal · decisions made (and the ones still open) · steps, each with *what changes*, *files touched* and *done when* · behaviour table or other proof · risks · out of scope. Plan only the next stage in detail; later stages stay a row in the phase table until they are next.

## Rules

- Say what is unverified (a spec detail, a library behaviour) in the plan instead of asserting it. Step 1 of a stage may be "read the spec".
- A plan is not a promise. Update it when reality changes, and keep the README and the published artifact in sync.
- When a stage starts, its plan file stays, and the branch doc (`docs/branches/NN-…`) records what actually happened.
- Every stage's branch doc ends with a **Try it end to end** section: numbered steps from a clean start to the finished feature, each with the exact command and the expected output. Mark any step that was not run as untested. Link to it from `docs/connecting-clients.md`.
- **The user tests each step before it is committed.** Every step's section in the branch doc must end with its own **Test it yourself** subsection, numbered from 1, that lists the commands to test it, with the expected output, and say which ones were run and which were not. Do not commit a step until the user has tested it and said so.
- Whenever a package is installed or introduced, the branch doc explains it in a **New packages** table: what it is, why it was chosen over alternatives, where it is used, and its version. Add it in the same change that adds the package.
- **Introduce every new thing with its purpose.** The same branch doc also explains, in a **New names and terms** subsection, each name imported from a new package (for example `Counter`, `Registry`), each new term the step brings (for example scrape, label, cardinality), and each new option, callback or type of our own. For each one: what it is, what it is for, and where it appears in the code, with a real line of output or code where one helps. A built-in import counts too, so a **New packages** section that says "None" still lists what the new files import and what each import is for. Write it in the same change that adds the thing, not afterwards.

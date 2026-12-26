---
description: Compare two finished runs of the same test (did a new build get slower?)
argument-hint: <baseline-run-id> <new-run-id> [--tolerance <percent>] --project <project>
---

Run `npm run -s perf -- compare $ARGUMENTS` (it needs `--project <project>`; if missing, list the folders in
`projects/` and ask, never pick one). If a run id is missing, list the newest folders in `projects/<project>/runs/` that contain
`run-meta.json` and ask which two to compare. Show the result line, the reasons and the file path, in at most 8 lines.
Do not rerun a test and do not change the tolerance yourself: both are human decisions.

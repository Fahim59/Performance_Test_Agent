---
name: investigation-report
description: Step 6 of a performance test (/perf_report <run-id>). Verifies the target load was achieved, combines k6 results, thresholds, business checks and Chrome observations into a verdict with an evidence-based root-cause hypothesis, and writes projects/<project>/reports/<journey>/<id>/report.html (plain-language summary) and technical.md/.html. Release decisions stay with the human.
argument-hint: <run-id> --project <project>
---

# Investigation and reporting

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

1. If no run id was given, list the newest folders in `projects/<project>/runs/` that contain `run-meta.json` and ask which.
2. Spawn the `investigation-reporter` agent with the project and the run id. It runs `summarize`, writes `analysis.md`
   and renders the report with `npm run -s perf -- report <id> --project <project>`.
3. Show the human, in at most 8 lines, not counting `customer_statement`:
   - "Load achieved: yes/no" first (per phase if any phase was not reached),
   - verdict and the main reason,
   - `customer_statement` from report-data.json, word for word and line by line ("What did the customer feel, and where did the time go?"),
   - "Based on N browser observations (complete/incomplete/skipped)",
   - the report paths: `projects/<project>/reports/<journey>/<id>/report.html` (summary to share) and `technical.md` / `technical.html` (same folder).
4. End with: "Release, risk and rerun decisions are yours. Section 6 of the report is for that decision."
   Do not recommend go/no-go as a decision. You may list what a rerun would need if the human asks.
5. Offer once to publish the HTML report as a private artifact for sharing; only publish if the human says yes.

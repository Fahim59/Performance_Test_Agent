---
name: journey-discovery
description: Step 1 of a performance test (/discover_journey). The QA engineer describes a business journey (user story + success condition); the journey-discovery agent follows it once in Chrome and records start, end, success condition, setup vs measured actions and API calls; the human approves start, end and success condition.
argument-hint: <journey_name> [environment] --project <project>
---

# Journey discovery

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

0. New project: the human names it, then `npm run -s perf -- init-project <project>` creates the folder, an
   environment file and `.env`. The human fills in both; never ask for secret values in chat.
1. Collect from the human (ask only for what is missing, one AskUserQuestion call):
   journey name (snake_case), user story, success condition in business words, environment
   (`projects/<project>/environments/*.yaml`; if none fits, ask for base_url, its `type` (dev, staging or test; never guess
   it from the address, and stop when it is production) and an agreed `max_journeys_per_minute`, then write a new environment file from `templates/environment.yaml`).
2. If `projects/<project>/journeys/<name>/journey.yaml` already exists with an approval, show it and ask whether to rediscover.
3. If the journey needs a login, ask the human to log in in Chrome before discovery (the agent never types
   credentials, and login is usually setup). If the environment has an API base URL, put it in the
   environment `variables` first so the agent can look for API docs (swagger/OpenAPI).
4. Spawn the `journey-discovery` agent with the project, name, story, success condition, environment name, and
   whether the human is logged in. Do not drive Chrome yourself (keeps this context small).
   If it stops incomplete, show what it found and what is missing; rerunning is the human's decision.
5. Show the human the agent's summary: start, end, success condition (business / UI / API), each action
   with setup or measured, and the APIs per action.
6. Ask the open questions with AskUserQuestion (max 4 per call). Ask only about business intent, for example
   "Is login part of the measured journey?". Write the answers into the record (change `kind`, remove the
   answered question). Do not assume answers.
7. Ask for approval with AskUserQuestion: "Approve start, end and success condition for <name>?"
   Options: "Approve", "Change something". Only on "Approve", set in the record:
   ```yaml
   approval:
     approved_by: <the human's name or role as they gave it; ask if unknown>
     approved_at: <ISO timestamp>
     approved_items: [start, end, success_condition]
   ```
8. Validate: `npm run -s perf -- lint-journey <name> --project <project>` (it says OK and "Not prepared yet").
9. Next step for the human: `/prepare_journey <name> --project <project>`.

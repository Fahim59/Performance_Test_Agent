---
description: Permanently delete one project and all its data (asks first; other projects are not touched)
argument-hint: --project <project>
---

1. Run `npm run -s perf -- remove-project $ARGUMENTS`, without `--confirm`. It only lists; nothing is deleted. It needs
   `--project <project>`; if missing, list the folders in `projects/` and ask, never pick one.
2. Show the human the list, then ask with AskUserQuestion: "Permanently delete project <project> and everything listed?"
   Say that none of it is in git, so it cannot be restored from there.
   Options: "Keep the project", "Delete <project> permanently".
3. Only after "Delete": run `npm run -s perf -- remove-project --project <project> --confirm <project>` and show its result.
   Never add `--confirm` before the human answered. One project per command.
4. If it refuses or fails, show the message and stop. Never delete project files another way.
5. Do not commit: git ignores `projects/`, so there is nothing to commit.

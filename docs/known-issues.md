# Known issues

Small problems that are known and not fixed. As far as we know, none of them gives a wrong PASS or a wrong FAIL.

| What happens | When | How likely |
|---|---|---|
| The statement at the top names a step's time in a phase and also says that phase "was not measured". | A run with a baseline and more than one observed phase, where the browser tool failed during the journey in that phase, after some of its steps had worked. | Low to medium in spike and stress runs with a tool failure. Not possible with one observed journey. |
| A PASS says in its reason that a browser observation is "incomplete because of a browser tooling error", while the report counts the same journey as finished. | The browser tool fails after the page has confirmed the final result. The verdict is right: the journey did finish. | Low |
| A lowered verdict is shown without its reason, for example only "FAIL". | The investigation (`analysis.md`) writes only the verdict word in the first paragraph under "### Verdict" and the reason in a later one. The reason can still be read in `analysis.md`. | Low: the instructions ask for the reason in the first paragraph. |
| The browser journey takes up to 5 s longer at its end. | A step's time is only known as a range, and a call that overlaps it never finishes. Step times and the verdict do not change. | Low |
| A note under the with/without-load table says "Infinity to -Infinity journeys per step". | Observation files in the oldest format, together with a baseline, in a phase whose only step was broken off by the browser tool. | Very low: the tool no longer writes this format. |

## Limits of the browser times

- One browser call may last about 2 minutes. If the 12 to 14 steps of one call together take longer than that, for example
  on a very slow page where every step still ends within its own limit, the browser tool breaks the call off. The result is
  then INCONCLUSIVE (a tool error), not FAIL. Unlikely: these steps normally take a few seconds together.
- On a very heavy page (one look at the page text costs more than about 10 ms), step times can become ranges. A range gets
  no ratio and is never called a slowdown.
- The last step ends when the final result is visible. If that step is marked `setup`, its time, like that of every setup
  step, does not count toward `browser_journey_max_seconds`.

## Not yet proven

- A comparison of the baseline with the load, made with the shared page script (one script per page, short steps), has not
  been seen on a real site yet. In the one real load run with it, the site stopped answering in time and the browser
  journey ended at its first step, so there was nothing to compare. The baseline itself, the check that the journey fits
  and the report worked in that run, and the comparison is covered by tests.

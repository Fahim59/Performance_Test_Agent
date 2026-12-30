# Plan: does this tool find problems better than plain k6 and k6 browser?

**Status: on hold.** Two gaps this plan showed are closed first (slow without load, facts about a stuck step). The expectations below describe the tool before that change.

**Cases and expected answers** (fault; right place; caused by load?)
1. Search API +1.0 s from 50 searches/min; app API; load
2. Item list API always +2.2 s; app API; not load
3. "Add item" blocks the page 0.9 s with JavaScript; browser; not load
4. Search answers 200, but 1 in 8 times the page does not show the result; browser; not load
5. New local "third-party" service on its own port, always 2.0 s, called at Save; third party; not load
6. Every 45th save fails, only above 50/min: about 2% of the top step, under 1% of the whole run; app API; load
7. No fault, in two separate slots (7a, 7b); the right answer is "no problem"

**Scoring, per run:** found, right place, load or not, false alarm (any problem named that is not there): 0 or 1 each, never added up. Only 3 to 0 between two ways counts as a clear difference; 2 to 1 is "open".

**Same for all:** steps of 14, 28, 42 and 56 journeys/min, 2 min each (8.5 min). Limits as in today's demo profile: p95 800 ms, p99 1500 ms, 99% good journeys, 1% HTTP errors.

**Order of work**
1. Build faults, answers and scoring; check each fault by hand with single requests; commit.
2. The writer makes A and B, tries them on the healthy shop only, then they are frozen and committed. C's journey files are updated and frozen too.
3. Runs in a mixed order fixed in advance, with a fresh shop each time. Nothing is repaired or repeated; failed runs are reported.

**Blind parts**
- Writer and judge are separate Claude sessions in folders outside this repo, because agents started here read `CLAUDE.md` and would know the tool.
- The writer gets the journey, load, limits and a shop copy without fault code. I check its log for files it should not have opened.
- A new judge session per output answers the four questions without seeing the expected answers. A script then compares them with the committed file.
- What still gives it away: C has a written report with a verdict, a no-load comparison and an AI analysis; A and B are mostly k6 numbers; A has no browser data. Removing names cannot hide that. The judge also guesses the maker, and I report how often it is right.

**Runs and time:** 8 slots x 3 ways x 3 runs = 72 runs, about 12.5 hours, one at a time, best over two nights. My preparation, reports and judging: roughly one hour more (estimate). Leave the computer alone: earlier runs used only 7 to 36% CPU on average, but other work disturbs the times, and only C notices a busy computer. I log CPU for all three ways.

**Where I expect this tool to lose or draw**
- Case 3: loses to B. It mainly names what got slower than without load, and this is equally slow without load. B has a standard metric for slow clicks.
- Case 5: loses to or draws with B, for the same reason. A probably misses it.
- Case 4: draws with B on "found", but probably loses "right place": its report says "cause not established" when a customer gets stuck.
- Cases 1, 2 and 7: draw. Case 6: beats A and B only if they have no limits per load step; a good script may have them.
- Handwork: probably loses to A. Today's demo journey needs 6 files and about 250 lines, template comments included. I count files, lines and changed settings for each way, and who wrote them.

**Weak points of this proof**
- The same AI built the tool and the shop, chose these faults knowing the tool, and also writes A and B and judges.
- One tiny local shop, one journey, big and clean faults, 3 runs: this shows examples, not general proof. Small faults and real networks are not tested.
- C's output includes AI analysis; A and B rely on the judge to read the numbers.

**Decisions I need from you**
1. A new small git repo beside the tool for shop copy, answers, scripts and results? I recommend yes: this repo ignores `projects/`, and `Demo_Shop` is not in git.
2. May the shop copy get the local third-party service? The journey must then be validated once more in your Chrome.
3. Browser time limit for B and C: off, as in new profiles (recommended), or your number? A healthy journey takes about 0.25 s. A low limit would help C in cases 3 and 5.
4. Case 4 can already fail in C's no-load part (about 1 run in 3), and the tool then sends no load. Count that output as it is (recommended), or allow load without it?
5. One "Start test" for all 72 unattended runs, or one per night?
6. Will you score 12 outputs blind yourself, to check the judge? I recommend yes.

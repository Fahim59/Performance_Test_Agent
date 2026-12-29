# Performance test report: {{journey}} ({{test_type}})

| | |
|---|---|
| Run | `{{run_id}}` |
| Environment | {{environment}} ({{base_url}}) |
| Started (T0) | {{t0}} |
| Load model | {{load_model}} |
| Chrome follows | {{observed_journey}} |
| Planned duration | {{duration}} |
| k6 state | {{state}} (exit code {{k6_exit_code}}) |
| Report generated | {{generated_at}} |

> **Proposed verdict: {{verdict}}**{{verdict_note}}
>
> {{customer_statement}}
>
> {{observation_sentence}}
> Release, risk and rerun decisions stay with the human reviewer (see the last section).

## 1. Was the target load achieved?

This is checked first. If the target load was not reached, the thresholds below do not describe the system at the requested load.

{{load_table}}

{{journey_table}}

{{charts}}

## 2. Thresholds (set by the human in the profile)

{{threshold_table}}

## 3. API results (k6, measured actions only)

{{overall_table}}

### Business-check failures (sample)

{{failed_samples}}

### k6 errors

{{k6_errors}}

## 4. Real-user observations (Claude in Chrome)

{{observation_sentence}}

{{observation_table}}

{{observation_steps}}

{{baseline_section}}

### Skipped observations

{{skipped_list}}

## 5. Verdict reasoning

Mechanical rules (runner): {{verdict_reasons}}

{{analysis}}

## 6. Human decision

The tool does not make release decisions. Fill in after review.

| Decision | Owner | Notes |
|---|---|---|
| Release: go / no-go | | |
| Accepted risks | | |
| Rerun needed? (what changes) | | |

## Appendix: profile used

```json
{{profile_json}}
```

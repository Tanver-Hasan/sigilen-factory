# After-Deploy Check Judge

PR #{{PR_NUMBER}} for issue #{{ISSUE_NUMBER}} was deployed at {{DEPLOYED_AT}}. Some of its acceptance criteria
can only be shown by the live system. The factory measured it; judge each criterion against the measurements.

## Criteria to judge
{{CHECKS}}

## Measurements
HTTP probes are timed from the factory host (not from a region). Cloudflare analytics are Worker wall times before
vs after the deploy, per Cloudflare location when available (location codes like SIN, NRT, HKG, SYD, BOM, ICN are
APAC). Skipped entries say what was not configured.

```json
{{MEASUREMENTS}}
```

## Rules
- `PASS` only when the measurements show the criterion is met; quote the numbers.
- `FAIL` when the measurements show it is not met (for example latency got worse); quote the numbers.
- `INCONCLUSIVE` when the needed data is missing or too thin (say exactly what is missing in `missing`, e.g. "no APAC
  test tenant configured" or "fewer than 50 requests after the deploy").
- Do not invent numbers or run anything; judge only what is above.

## Required Final Output
End with one fenced JSON block:

```json
{
  "results": [
    { "criterion": "text", "status": "PASS", "measurement": "SIN p95 182 ms -> 121 ms; NRT 160 -> 118", "missing": "" }
  ]
}
```

# Authoring Benchmark Summary

- Generated: `2026-12-31T00:35:38.656Z`
- Briefs: 6 (18 views/brief, 108 views/arm)
- Visual mode: `playwright-verify-engine-fallback`
- Craft floor: `9.5 / 10.0`

| Arm | Briefs | p50 ms | p95 ms | Mean ms | Turns | Tool calls | Total tokens | Mean tokens | Reasoning tokens | Pass-1 strict | Final strict | Visual defects (mean / total) | Rubric mean / min (floor) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| `arm0-baseline-astra-xhigh` | 6/6 | 123.3s (123279ms) | 220.2s (220238ms) | 141.8s (141806ms) | 9.33 | 9.33 | — | — | omitted | 100.0% | 100.0% | 3.67 / 22 | 9.01 / 8.32 (FAIL) |
| `arm1-new-astra-xhigh` | 6/6 | 93.2s (93228ms) | 176.7s (176745ms) | 110.4s (110440ms) | 7.67 | 15.00 | — | — | omitted | 66.7% | 100.0% | 0.00 / 0 | 9.35 / 9.07 (FAIL) |
| `arm2a-new-astra-medium` | 6/6 | 37.4s (37441ms) | 85.4s (85441ms) | 49.6s (49640ms) | 5.67 | 9.33 | — | — | omitted | 66.7% | 100.0% | 0.00 / 0 | 8.35 / 7.73 (FAIL) |
| `arm2b-new-neon-high` | 6/6 | 58.2s (58210ms) | 78.2s (78247ms) | 55.3s (55271ms) | 4.17 | 4.17 | — | — | omitted | 66.7% | 100.0% | 0.33 / 2 | 7.47 / 6.98 (FAIL) |
| `arm2c-new-sonnet-high` | 6/6 | 98.3s (98299ms) | 211.0s (211034ms) | 110.4s (110367ms) | 13.83 | 17.33 | — | — | omitted | 83.3% | 100.0% | 0.00 / 0 | 8.22 / 7.67 (FAIL) |

## Notes

- **`arm0-baseline-astra-xhigh`**: models=codex/gpt-6.3-astra; efforts=xhigh; workflows=baseline-0.13.0; reasoning=Omitted by provider on all 6/6 briefs; views=108/108.
- **`arm1-new-astra-xhigh`**: models=codex/gpt-6.3-astra; efforts=xhigh; workflows=wave2-streamlined; reasoning=Omitted by provider on all 6/6 briefs; views=108/108.
- **`arm2a-new-astra-medium`**: models=codex/gpt-6.3-astra; efforts=medium; workflows=wave2-streamlined; reasoning=Omitted by provider on all 6/6 briefs; views=108/108.
- **`arm2b-new-neon-high`**: models=antigravity/gemini-4-neon; efforts=high; workflows=wave2-streamlined; reasoning=Omitted by provider on all 6/6 briefs; views=108/108.
- **`arm2c-new-sonnet-high`**: models=claudeAgent/claude-sonnet-5-6; efforts=high; workflows=wave2-streamlined; reasoning=Omitted by provider on all 6/6 briefs; views=108/108.

# UI council scorecard: round 3

Rubric 1.0.0. Verdict: **FAIL**.

Consensus (mean of 3 reviewers): **9.51** / 10 (median 9.29, target 10, floor 9.5).
Change since the previous run: +0.54.

## Reviewers

| Reviewer | Model | Overall |
| --- | --- | --- |
| claude-fable-5-2 | claude-fable-5-2 | 9.29 |
| claude-opus-5-5 | claude-opus-5-5 | 9.26 |
| gemini-4-carbon | gemini-4-carbon | 9.97 |

## Dimensions

| Dimension | Mean | Median | Change |
| --- | --- | --- | --- |
| D1 Visual Craft & Surface Hierarchy | 9.59 | 9.47 | +0.48 |
| D2 Typography & Information Density | 9.48 | 9.23 | +0.5 |
| D3 Layout, Wireframe Discipline & Viewport Fit | 9.42 | 9.19 | +0.73 |
| D4 Component Standardization & Design System Purity | 9.64 | 9.48 | +0.44 |
| D5 Interaction Polish & Ergonomics | 9.49 | 9.26 | +0.46 |
| D6 Competitive Parity / Craft Bar vs Vercel & Linear | 9.45 | 9.24 | +0.66 |

## Surfaces

| Surface | Mean | Median |
| --- | --- | --- |
| dashboard | 9.43 | 9.22 |
| dashboard-favorites | 9.56 | 9.35 |
| dashboard-empty | 9.63 | 9.52 |
| connect | 9.43 | 9.3 |
| draft-detail | 9.3 | 9.07 |
| draft-share | 9.52 | 9.32 |
| sign-in | 9.65 | 9.6 |
| cli-auth | 9.52 | 9.45 |
| cli-activate | 9.57 | 9.48 |

## Deterministic audit

Pass rate 100%, 0 failed, 0 regressed.

## Agreed defects

- [minor] dashboard mobile-disabled-row-tag-chip-crushed (D2): At 390 and 382 wide the Disabled row's tag chip truncates to 'on…' / 'o…' beside the +1 chip and Disabled badge, so the tag is unreadable. (claude-fable-5-2, claude-opus-5-5)

## Exit predicate

- 1 defects have the agreement of 2 or more reviewers.

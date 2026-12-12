# UI council scorecard: round 1

Rubric 1.0.0. Verdict: **FAIL**.

Consensus (mean of 3 reviewers): **6.98** / 10 (median 6.98, target 10, floor 9.5).
Change since the previous run: +2.08.

## Reviewers

| Reviewer | Model | Overall |
| --- | --- | --- |
| claude-fable-5-2 | claude-fable-5-2 | 6.81 |
| claude-opus-5-5 | claude-opus-5-5 | 6.98 |
| gemini-4-carbon | gemini-4-carbon | 7.15 |

## Dimensions

| Dimension | Mean | Median | Change |
| --- | --- | --- | --- |
| D1 Visual Craft & Surface Hierarchy | 7.27 | 7.28 | n/a |
| D2 Typography & Information Density | 7.17 | 7.06 | n/a |
| D3 Layout, Wireframe Discipline & Viewport Fit | 6.62 | 6.56 | n/a |
| D4 Component Standardization & Design System Purity | 7.16 | 7.17 | n/a |
| D5 Interaction Polish & Ergonomics | 7.04 | 7.06 | n/a |
| D6 Competitive Parity / Craft Bar vs Vercel & Linear | 6.61 | 6.61 | n/a |

## Surfaces

| Surface | Mean | Median |
| --- | --- | --- |
| dashboard | 6.99 | 6.92 |
| dashboard-favorites | 7.29 | 7.25 |
| dashboard-empty | 7.07 | 7 |
| connect | 7.11 | 7.08 |
| draft-detail | 6.54 | 6.58 |
| draft-share | 6.38 | 6.25 |
| sign-in | 7.78 | 7.83 |
| cli-auth | 7.02 | 7 |
| cli-activate | 6.63 | 6.58 |

## Deterministic audit

Pass rate 100%, 0 failed, 0 regressed.

## Agreed defects

- [blocker] connect code-copy-overlap (D3): On mobile and folded portrait the copy icon covers the end of the command and the command is cut with no cue. Reserve a 44 px right gutter in the code block (padding-right), add horizontal scroll with an edge fade, and center the button vertically. (claude-fable-5-2, claude-opus-5-5, gemini-4-carbon)
- [blocker] draft-detail version-table-wrap (D2): Version history cells wrap at 1440: '62.5' over 'KB', ref split over two lines, two-line commits, 81 px rows. Set white-space: nowrap on size, published and version, truncate commit and ref with ellipsis and a tooltip, right-align the Size header, and aim for 44 px rows. (claude-fable-5-2, claude-opus-5-5, gemini-4-carbon)
- [major] cli-activate breadcrumb-mobile-clip (D3): On mobile the breadcrumb is cut on the left ('ressbed') and right ('Activate ...'). Show only the current crumb below 480 px and truncate with ellipsis at the end only. (claude-fable-5-2, gemini-4-carbon)
- [major] dashboard-empty button-link-underline (D4): 'Connect' and 'Deploy your own' show underlined labels inside buttons. Add text-decoration: none to the anchor-as-button variant in the design system. (claude-fable-5-2, gemini-4-carbon)
- [major] draft-share done-link-underline (D4): 'Done' on the share page is an underlined link inside a button with a back arrow; the dialog version is a plain button. Remove the underline in the anchor-as-button variant and use one label and style in both. (claude-fable-5-2, claude-opus-5-5, gemini-4-carbon)
- [minor] connect step-number-duplicate (D2): Steps show a numbered badge and a '1.' text prefix. Remove the text prefix. (claude-fable-5-2, claude-opus-5-5)
- [minor] dashboard-favorites star-light-color (D1): The light-theme star renders brown (about #9a4a12). Use an amber token with AA contrast, such as amber-500 or amber-600, to match the dark-theme hue. (claude-opus-5-5, gemini-4-carbon)
- [minor] draft-share general-access-copy (D2): 'Everyone in owner' plus an 'owner' badge repeats the workspace name and reads as a role. Write 'Everyone in the owner workspace' and drop the badge. (claude-fable-5-2, claude-opus-5-5)

## Exit predicate

- Consensus 6.98 is under the floor 9.5.
- 8 defects have the agreement of 2 or more reviewers.

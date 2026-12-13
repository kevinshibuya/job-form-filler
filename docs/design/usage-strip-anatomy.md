# Usage strip anatomy

The Side panel's Usage strip (spec #120, ticket #134) is transcribed from T3
Code's Usage overlay, read from screenshots of its Limits and Tokens tabs and of
one account's detail popover, taken from the running app on 2026-12-12. The
screenshots show account names and stay outside the repo. This file records
anatomy only. Sizes are CSS pixels as the overlay draws them at a 1440px-wide
window.

The spine is the Limits tab: per Provider, one block per Limit window. The
Tokens tab's Breakdown table is the one graft, for the Session's Usage.

## Inventory

| Slot | Record |
| --- | --- |
| Top bar | A breadcrumb ("Usage / environment / provider") at the left. At the right, a segmented control (Cost, Tokens, Limits), then a refresh icon button (a circular arrow, no label), then a close ✕. A 1px hairline under the bar. |
| Provider heading | The Provider's logo, 16px, then its name, about 15px, regular weight, full contrast. About 24px above its first window, 40px below the last window of the Provider before it. |
| Window block | One rounded rectangle per Limit window, about 12px radius, 1px border one step off the ground, no shadow. About 12px between blocks. Inside, two columns: the reading at the left, the meter at the right. |
| Window label | "Session", "Weekly", or "Weekly · <model>" (a middle dot between them), about 15px, regular weight, full contrast. |
| Window figure | Under the label, the share as a large number, about 28px, semibold, with "left" after it in muted 15px. Under that, a muted line with a circular-arrow glyph and the time to the reset ("in 4h 34m"). |
| Meter | A bar about 18px tall, 6px radius, filling the right column. The filled part is a solid fill in the Provider's colour; the unfilled part is a muted diagonal hatch. A small dark chip at the bar's right end holds a circular-arrow glyph and the time to the reset, "4h 34m" or "2d 9h": two units, largest first, no seconds. |
| Unavailable | No unavailable state was on screen. |
| Breakdown row (graft) | In the Tokens tab: one row per model, the model id at the left in regular 15px, the token figure right-aligned in tabular figures, compact ("3.29B", "131M", "4.09M"). Rows divided by 1px hairlines. The parts are a legend elsewhere on the tab: "Input", "Cache read", "Output", each a label in muted text and a compact figure. |
| Account popover | Opened from an account's segment of a meter: a dark card with the Provider's logo and name, then label and value pairs in two columns ("Left", "Resets" with a date and "in 6d 8h"). Not taken: the Side panel has no room for a second layer. |

## What the Side panel takes

The Side panel is about 400px wide, so the two columns of a window block stack:

- a "Usage" heading row with the refresh icon button at its right end, as the
  top bar carries it at its right end. The segmented control and the
  breadcrumb are not taken: the Side panel shows one Session and every
  Provider, so there is nothing to switch.
- the Session's Usage first, as Breakdown rows: the model id at the left, the
  compact token figure at the right, and under it one muted line of the three
  parts ("input · cached · output"), the legend's words moved under the row
  since the strip has room for them there and not beside it.
- then each Provider: its name as the heading, no logo (the panel draws no
  icons), and one block per Limit window. The block's first line is the label
  at the left and the share at the right, at the panel's 13px; the share is
  "N% used", since the ticket shows the share used. The second line is the
  meter, 6px tall at panel scale, with the reset chip's text ("↻ 4h 34m") after
  it in muted text. The filled part is the panel's neutral ink; the hatch is
  left out, as a flat muted track at panel scale reads the same.
- an unavailable Provider keeps its heading and shows one muted line,
  "unavailable: <reason>", in place of its blocks.

The large figure, the "+N% in …" line and the account popover are cut: the
Side panel has room for one line of reading per window.

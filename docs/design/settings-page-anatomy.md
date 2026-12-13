# Settings page anatomy

The settings page's layout is transcribed from T3 Code's settings page, read from
seven screenshots of its sections (General, Appearance, Chat, Providers, Browser,
Devices, Projects) taken on 2026-11-18. The screenshots stay outside the repo.
This file records anatomy only: what is there, in measurable terms, and what the
page takes from it. Sizes are CSS pixels at a 1440px-wide window.

The spine is the General section, the plainest one: a nav column, a top bar and
one centred column of grouped rows. The other six are read for the parts General
lacks, and each part taken from them is named below as a graft.

## Inventory

| Slot | Record |
| --- | --- |
| Frame | Two columns, full height. A nav column about 240px wide on the left, the content on the right. A 1px vertical hairline divides them. The nav column's ground is one step lighter than the content's in the dark scheme. |
| Nav column, top | A search field with a magnifier icon, the placeholder "Search" and a `/` key hint, full column width. |
| Nav items | One row per section: a 16px line icon, then the section name in regular weight, about 15px. Rows are about 36px tall, 8px apart, inset 8px from the column's edges. No chevrons, no counts, no badges. |
| Nav, current item | The current section's row has a filled rounded rectangle behind it, about 8px radius, one step lighter than the column, and its label goes from muted to full contrast. No accent colour and no side rule mark it. |
| Nav groups | After the first run of items, groups start with a small muted label ("Agents", "Code", "Connections"), about 13px, no caps, no rule above it. |
| Nav column, bottom | An avatar for the signed-in user. |
| Top bar | A breadcrumb, "Settings / <Section>": "Settings" muted, a muted slash, the section name at full contrast, about 15px. About 64px tall, with a 1px hairline under it across the whole content column. Right cluster, in order: an optional text action with an icon ("Restore device defaults", General only), then a close ✕. No CTA button. |
| Scope bar | On Providers, Browser, Devices and Projects only: a muted sentence, "Applying settings for", with two outline dropdown buttons inline. |
| Content column | One column, about 850px wide, centred in the content area with large side margins. It scrolls under the top bar. |
| Section title | A heading above each group, about 17px, semibold, sentence case, outside the group, aligned with the rows' text and not with the group's border. About 40px above it, 16px below. |
| Section title, with actions | On Appearance, Browser and Devices a title row carries actions at its right end: small outline buttons with a leading `+` ("Add theme", "Add source", "Add profile"). |
| Intro line | On Projects one muted sentence sits above the list in place of a section title ("Choose a project to manage …"). |
| Group | A rounded rectangle, about 12px radius, with a 1px border and a ground one step off the page's. Rows inside are divided by 1px hairlines that run the group's full width. No shadow. |
| Row | Left: a title, about 15px, medium weight, full contrast, then one or two lines of muted description, about 13px, measure up to about 90 characters. Right: one control, vertically centred: a switch, an outline dropdown, or an outline text field. Padding about 16px by 20px. |
| Row, nested list | On Browser one row holds an inner bordered list ("Default", a named profile) with its own hairlines, inset 20px, each inner row with its value at the left and a small icon action at the right. |
| Row, collapsed extra | A last row "› Advanced" in muted text, a chevron and a label, that opens more rows. |
| Two-pane group | On Providers a group splits into a list on the left and the chosen item's rows on the right. |
| Shape vocabulary | Rounded rectangles at two sizes: the group, about 12px radius, and the controls and the current nav item, about 8px. Switches are full pills. Everything else is square-edged text on hairlines. |
| Colour roles | Ground: near-black for content, one step lighter for the nav column and the groups. Text: white for titles and the current nav item, grey for descriptions, nav items and the breadcrumb's first part. Borders and hairlines: dark grey. Accent: one blue, only on a switch that is on and on a selected tile's outline (Appearance). Data colours (theme swatches, project initials) appear only as content, never as UI surface. A light scheme exists with the same roles. |
| Monospace | Version numbers on Providers ("v0.170.0") and file paths in fields are set in a monospace face. |
| Density | General shows three sections and eight rows in one screen. Devices shows two groups of three rows and leaves the lower half of the page empty. |

## Absence list

Not in any of the seven, and so not in the page:

- No eyebrow or kicker above a section title, no badge or pill beside one, except
  the one "Default" tag on Browser's inner list.
- No icons beside rows. Icons appear only in the nav column and in the Providers list.
- No drop shadows, no gradients, no accent rule on a group's edge.
- No stat strip, no counts in the nav, no progress bar.
- No primary filled button anywhere. Every action is an outline button or a text action.
- No card grid, except Appearance's tiles, which hold pictures.
- No footer.

## What the page takes

The page has one section in this spec, Mail. Every part of it traces to a row
above, to the Onboarding view, or to the ticket.

| Page part | Traces to |
| --- | --- |
| Two columns, nav column on the left with a hairline, content on the right | Frame |
| Nav column holds one item, Mail, with a line icon, drawn current | Nav items, Nav current item |
| The nav list is built from a list of sections, so specs B and C add theirs as items | Nav items, Nav groups (the ticket asks for room) |
| Top bar with the breadcrumb "Settings / Mail" and the hairline under it | Top bar |
| Content column about 850px wide, centred | Content column |
| The wizard's intro, one muted sentence under a heading | Intro line, and the Onboarding view's heading and muted line |
| Section title "Create your Google client" with nothing at its right | Section title |
| One group per step, a step's title and its text on the left, its controls on the right | Group, Row (the ticket asks for one card per step) |
| The done mark as a switch at the right end of the step's title row | Row (a switch is the reference's on/off control), accent blue only when on |
| "Open in Google Cloud" as an outline button beside the switch | Row's right-hand control, outline geometry |
| The values to paste as an inner bordered list, each value in monospace with a Copy text action at its right | Row nested list, Monospace |
| "Done when" as a muted line under a step's text | Row description |
| The Project ID box in step 1 as an outline text field | Row's outline text field |
| Light and dark schemes from the system setting | Colour roles |

Cut, because the page has nothing for it to do yet:

- The search field and its `/` hint: one section needs no search.
- The nav group labels: one item has no group. Specs B and C add labels when they add groups.
- The avatar: the page has no signed-in user to show.
- The close ✕: the page is a browser tab, and the tab closes it.
- "Restore device defaults", the scope bar, title-row actions, the "Advanced" row
  and the two-pane group: no setting here has a default, a scope, an add action,
  extra rows or a list to choose from.

## The Providers section (spec #120, ticket #135)

Transcribed from the owner's screenshot of T3 Code's Providers section, taken on
2026-11-18 with the seven above, at the same scale. The spine is that one
screenshot; the page frame stays as recorded above. Account names, addresses and
machine names in the screenshot are left out of this file.

### Inventory

| Slot | Record |
| --- | --- |
| Scope bar | "Applying settings for" and two outline dropdowns, above the title. |
| Title row | "Providers", the section title's size and weight, then a 16px `+` icon 8px after it. At the row's right end two muted text actions, about 14px: "Update all", then a circular-arrow icon and "Checked 2m ago". |
| Group | One rounded rectangle across the whole content column (about 850px), split in two panes by a 1px vertical hairline. The left pane is about 270px, the right takes the rest. |
| List row | About 80px tall with its wrapped second line, padding about 16px by 20px. A 20px kind icon at the left. Line one: the Provider's display name, about 15px medium, cut with an ellipsis when long, then its version in monospace, muted, 8px after. Line two, muted, about 13px: "Authenticated · <plan> Subscription", wrapping inside the pane. A switch at the right, vertically centred. Rows divided by full-width hairlines. |
| List row, current | The chosen row's ground is one step lighter than the pane's. No outline, no accent. |
| List, last row | A `+` icon and "Add provider" at regular weight, no hairline under it. |
| Detail header | The kind icon and the display name, about 17px semibold; the version in monospace at the right end. No hairline under it. |
| Status row | Title "Status", then a muted line "Authenticated as <account> · <plan> Subscription". A hairline under it. |
| Field row | Title at the left (about 15px medium), with a muted one- or two-line description under it when the field needs one ("Path to the Codex binary used by this instance."). An outline text field at the right, about 220px wide and 28px tall, 8px radius, its value in regular text. Rows divided by full-width hairlines. "Display name" has no description. |
| Sub-heading | "Runtime", the section title's size, inside the pane, with about 40px above it and no hairline: it opens a run of field rows (binary path, home path, a second home path, launch arguments). |
| Saving | No Save button anywhere in the pane: a field's value is the setting. |
| Remove | Not in view. |

### Absence list

Not in the screenshot, and so not in the section: no filled button, no badge or
pill on a row, no coloured status dot (the state is words on the muted line), no
shadow, no card per Provider, no modal for adding one.

### What the section takes

| Section part | Traces to |
| --- | --- |
| Title "Providers" over one two-pane group | Title row, Group |
| A muted sentence under the title: a Provider uses the sign-in its CLI home already holds, and the tool never signs in | Intro line (Projects), the ticket's text |
| "Check again" with the circular-arrow icon, a muted text action at the title row's right end | Title row's "Checked 2m ago" action; relabelled, because the page re-runs the Self-check on demand and keeps no clock |
| A list row per Provider: name, then its kind muted in the version's slot; under it the state in words: "Signed in · <account type> · <plan>", or "Not installed" or "Signed out" with the detail line under it | List row (the kind replaces the version, which the Self-check does not read) |
| The chosen row on a lighter ground | List row, current |
| "+ Add provider" as the list's last row | List, last row |
| The chosen Provider's pane: name with its kind at the right end, a Status row, a Display name row, the "Runtime" sub-heading, a Binary path row and a Config home row, each with its description | Detail header, Status row, Field row, Sub-heading |
| A field saves when it loses focus or on Enter | Saving |
| "Remove" as an outline button in a last row of the pane | Field row geometry, the ticket's remove; the reference has none in view |
| The add form in the right pane: a Kind dropdown row, then the same field rows, then "Add provider" as an outline button | Field row, the scope bar's outline dropdown, the ticket's add; the form's controls take the Mail section's defaults |
| An error in the section, under the title, in the Mail section's alert style | The Mail section |
| Providers in the nav with a 16px line icon | Nav items |

Cut: the scope bar (one machine, one scope), "Update all" (the tool installs
nothing), the version (not read), the per-row switch (a Provider has no on/off),
the brand icons (the kind is named in words), the `+` beside the title (the
list's last row adds), the second home path and launch arguments (a Provider has
neither), and a nav group label (the page has two sections).

## The Model assignments section (spec #120, ticket #136)

Transcribed from the Models part of T3 Code's Providers section: the bottom of a
Provider's right pane, below "Environment". No screenshot was attached to the
ticket, so it was captured from the running app on 2026-12-12, for a Codex and
a Claude Provider, at 2880 by 1648 device pixels. The captures stay outside the
repo. The spine is that Models part; the page frame stays as recorded above.

### Inventory

| Slot | Record |
| --- | --- |
| Heading | "Models", the sub-heading size of "Runtime" and "Environment" (about 17px semibold), about 40px of space above it, no hairline. |
| Intro | One muted sentence under the heading, about 13px, two lines at most: where the model choices are kept and who shares them. |
| Toolbar | A rounded outline "Filter models" text field at the left, about 225px by 28px. At the right, a muted text action "Disable all", then a muted count, "14 models · 2 favorites". |
| Add action | A muted text action with a leading `+`, "Add custom model", right-aligned on its own line under the toolbar. |
| Group labels | "Favorites" and "All", muted, about 13px, left-aligned with the rows, with extra space above "All". |
| Model row | One line, about 28px apart, no hairlines between rows. Left to right: a 12px star (filled amber for a favourite, grey outline otherwise), the model's display name at full contrast, about 15px, then its id in monospace, muted, 8px after. At the right: a muted label ("Fast mode") where the model has it, two small arrow icons that reorder, then a pill switch. |
| Disabled controls | The first row's up arrow and the last row's down arrow are muted further. |
| Effort | Not in view. The pane offers no effort choice and no default-model dropdown. |
| Custom model | Only the "Add custom model" action, which was left closed. |

### Absence list

Not in the Models part, and so not in the section: no card per model, no
hairlines between model rows, no badge or pill (the "Fast mode" mark is muted
words), no filled button, no icon beside a row's text but the star.

### What the section takes

| Section part | Traces to |
| --- | --- |
| Title "Model assignments" and one muted sentence under it: the default follows the Providers that exist, and a change is used at the next AI call | Heading, Intro |
| One row per Task, in the Task list's order, the Task's glossary name at full contrast | Model row (the model's name becomes the Task's) |
| Under the Task's name, muted: "Default" or "Chosen", and for a chosen row a "Reset" text action after it | Model row's muted label ("Fast mode"), the toolbar's muted text action ("Disable all") |
| The row's controls at its right: three outline dropdowns, Provider, Model and Effort | The Chat section's outline dropdowns (graft), the Providers section's field-row geometry |
| The model dropdown lists each model by display name; its last choice, "Other model id…", opens an outline monospace field for a typed id | Model row's name and monospace id, "Add custom model" |
| The Effort dropdown's first choice is the model's default, named "Default", with the default's own name after it when the Provider names one | The ticket; the reference has no effort control |
| A muted line under the controls when a Provider's list cannot be read | Intro's muted line |
| The same-model warning, one amber line under the row's controls | The Providers section's signed-out state words (amber, words, no dot) |
| The row an anchor names on a ground one step lighter, as the Providers list's current row | The Providers section's current list row |
| One group around the rows, with hairlines between them | The page frame's Group (graft): the section stands alone on the page, not inside a pane |
| Model assignments in the nav with a 16px line icon | Nav items |

Cut: the filter field and the count (eight fixed rows need no filter), the
group labels (the rows keep the Task list's order, defaults and choices mixed),
the star, the reorder arrows and the switch (a Task's model is a choice, not a
favourite, an order or an on/off), and "Disable all".

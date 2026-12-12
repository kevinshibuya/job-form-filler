---
status: accepted
date: 2026-12-12
---

# The model may pick an Option from stored facts, and shows the quotes it rests on

ADR 0008 lets the model pick one of the page's Options only when a stored Value
is already identified. ADR 0014 then opened Generation to every question about
the user on a text Control, and the Control's kind began to decide whether the
tool helped: "Have you worked with TypeScript?" got a Draft on a text box and
nothing on a radio group. A Fact pick closes that. On a Needs input Field with
no Known key whose Control is a dropdown, a radio group or a checkbox group, the
model may point at the Options that what is stored about the user supports: the
Profile, the Resume, the Answer bank, Reusable Saved answers, About me and
Project notes. It answers with positions among the page's Options and never with
a Value, as ADR 0008 set, and the pick is proposed and waits for the user's
accept. A checkbox group gets a set of positions, and an Option left unticked
claims nothing.

Support follows the rule a Draft follows. Silence supports nothing: a Resume
that does not mention a technology is no ground for "No". The model derives no
number the sources do not state, and a rating or a level counts only when a
source states it, so a self-rating needs no rule of its own. Where nothing
stored supports a pick, the reply carries no position and names the gap, and the
row stays Needs input with that line. On a single-choice Control, support for
several Options that nothing stored ranks is no pick either. A stated number
that falls inside one Option's range supports that Option.

Every Fact pick comes with its Basis. From the Resume, About me or Project
notes it is a passage the model copies, and the Native host checks that the
passage appears word for word in the source the model names. From the Profile,
the Answer bank or the Saved answers it is a whole entry the model points at,
and the Native host shows that entry from the store. A quote of a Saved answer
that reads "Yes" would tell the user nothing. Text from the page is never a
source. A pick with a passage that fails the check is dropped. The row shows the
Basis beside the pick, and the Basis is not stored with the Saved answer an
accepted pick becomes. No second model reads a Fact pick. ADR 0004 gives every
Draft that reading because a false sentence can hide in free text, and a Fact
pick is one Option, or one set of them, beside the Basis the user reads before
accepting.

A Fact pick runs on the user's click, from the row's button or the bulk button,
and never by itself after a Scan. Each call carries the Resume and the other
sources, and a dropdown's Options are known only once its menu is opened
(ADR 0009), so the click opens that one menu to read it and commits nothing.
When the Options cannot all be sent, because the list is longer than a prompt
holds or the menu offers none when opened, no call is made and the row says
why. With a cut list the model can settle on a near miss while the right Option
sits further down.
The Fact pick is its own Task, with its own Model assignment (ADR 0011). An
accepted Fact pick is kept as a Saved answer, as an Option the user picks by
hand is. One the user never accepted is not stored.

Three alternatives were rejected. A reason in the model's own words is text
nothing can check against the sources. A pick from silence is the accommodation
failure of ADR 0014 on a radio group. A second model reading each pick costs a
call for what the user reads in one line, and it can be added if wrong picks
show up in use.

This amends ADR 0008 and the last paragraph of ADR 0014, which left a choice
Control with nothing stored closed. ADR 0008 still governs a Field whose stored
Value is identified. Demographic Fields stay Skipped. A Consent checkbox, a
question about accommodation needs and a Known key with nothing stored stay the
user's to answer. ADR 0006 holds: Mapping returns no value.

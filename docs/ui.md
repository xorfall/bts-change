# UI guide

## Screen map

| Place | File | Archetype | The question it answers |
|---|---|---|---|
| Findings | `screens/FindingsScreen.tsx` | Table explorer, then master strip + detail | Which items exist, which are synced, compared, failed? |
| Finding › Overview | `screens/detail/OverviewTab.tsx` | Reading | Document verdict, audit items, fields |
| Finding › Documents | `screens/detail/DocumentsTab.tsx` | Reading with sticky groups | What exactly changed in each document, and was other work mixed in? |
| Finding › Development | `screens/detail/DevelopmentTab.tsx` | Tables | Which commits and pull requests are linked |
| Finding › Activity | `screens/detail/ActivityTab.tsx` | Stream | What happened on the item, in order |
| Review items (start) | `screens/ReviewScreen.tsx`, `AiFocus.tsx`, `ImportDialog.tsx` | AI list + reading column | For one review item: what was asked, and what changed in its section (matched by caption, section number or heading title, or said not found)? |
| Finding › Find commits | `screens/detail/FindCommits.tsx` | Dialog, three ways | Which commits belong to a finding the tracker links none to: named in its activity, found on the code host, or pasted? |
| Review items › Export | `screens/ExportDialog.tsx` | Dialog: choose, running, saved | Which documents go out with each change's item, and what could not be tied to one? |
| Investigation | `screens/InvestigationScreen.tsx`, `SuggestionReview.tsx` | Documents + suggestions or live steps | Is the agent working, where does it stand, and which of its suggestions does the export take? |
| Findings › Reset | `screens/ResetDialog.tsx` | Confirmation | What exactly goes, what stays? |
| Diagnostics | `screens/DiagnosticsScreen.tsx` | Table explorer, photographable | What went wrong, where, when |
| Settings | `screens/SettingsScreen.tsx` | Single-column form | How it connects and what it looks for |

Shell (`App.tsx`): one left rail (compact under 1200 px), a top bar with Back and the fixed-width
job pill (`components/JobPill.tsx`).

## Navigation

`lib/navigation.ts` keeps the current Location (place, open finding and tab, open review item,
diagnostics query) and a history. Every place stays mounted and is only hidden, so filters and
scroll survive switching. Moving to another place, opening a finding from the full list and
following a link between places push history; moving inside a strip, switching tabs and closing
a detail replace it. Back: the top bar button, Alt+Left, the mouse back button, Windows'
browser-back command.

## Building blocks

| Component | Use |
|---|---|
| `Mark` | state shape + word: ok, running, warn, failed, unknown, none |
| `ErrorNotice`, `WarnNotice` | failures (code + ref) and warnings |
| `Button` | default, primary (one per area), risk, danger (only the final confirm of an irreversible act), ghost |
| `Tabs` | detail tabs with counts in a fixed slot |
| `Segmented`, `Toggles` | one-of and several-of choices (no native selects) |
| `Facts` | label/value pairs; empty values say "Not set" |
| `Disclosure` | one level of "Show ›" |
| `Popover` | anchored panel, closes on Escape / outside click |
| `Modal` | top-anchored dialog, Tab stays inside, Escape closes |
| `VirtualRows` | long tables |
| `DiffText` | a changed paragraph with inserted and deleted words |
| `CommitTable`, `UnlinkButton` | a finding's commits; the user's own can be chosen and unlinked |
| `lib/format.ts` | every date, commit, count and path format |
| `lib/states.ts` | the words and marks of every state |

## Adding a screen

1. Create `screens/<Name>Screen.tsx`; load data with `useCall('<method>', [args], [deps])`.
2. If it needs new data, add the IPC method (AGENTS.md rule 3).
3. Add it to `PLACES` and the render switch in `App.tsx`, with an icon in `ICONS`.
4. Add a step to `src/main/screens.ts` and run `npm run screens`; look at both themes.

## Switching the design language

`styles/tokens.css` is the warm paper preset; `styles/tokens-monochrome.css` is the neutral
monochrome preset with the same token names. Change the import in `main.tsx` to switch.

# UI guide

## Screen map

| Place | File | Archetype | The question it answers |
|---|---|---|---|
| Findings | `screens/FindingsScreen.tsx` | Table explorer, then master strip + detail | Which items exist, which are synced, compared, failed? |
| Finding › Overview | `screens/detail/OverviewTab.tsx` | Reading | Document verdict, audit items, fields |
| Finding › Documents | `screens/detail/DocumentsTab.tsx` | Reading with sticky groups | What exactly changed in each document, and was other work mixed in? |
| Finding › Development | `screens/detail/DevelopmentTab.tsx` | Tables | Which commits and pull requests are linked |
| Finding › Activity | `screens/detail/ActivityTab.tsx` | Stream | What happened on the item, in order |
| Diagnostics | `screens/DiagnosticsScreen.tsx` | Table explorer, photographable | What went wrong, where, when |
| Settings | `screens/SettingsScreen.tsx` | Single-column form | How it connects and what it looks for |

Shell (`App.tsx`): one left rail (compact under 1200 px), a top bar with the fixed-width job
pill (`components/JobPill.tsx`).

## Building blocks

| Component | Use |
|---|---|
| `Mark` | state shape + word: ok, running, warn, failed, unknown, none |
| `ErrorNotice`, `WarnNotice` | failures (code + ref) and warnings |
| `Button` | default, primary (one per area), risk, ghost |
| `Tabs` | detail tabs with counts in a fixed slot |
| `Segmented`, `Toggles` | one-of and several-of choices (no native selects) |
| `Facts` | label/value pairs; empty values say "Not set" |
| `Disclosure` | one level of "Show ›" |
| `Popover` | anchored panel, closes on Escape / outside click |
| `VirtualRows` | long tables |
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

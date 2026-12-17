# Diagnostics

The machine this tool runs on may send nothing back. Problems are understood from what is on
its screen: a photo of the Diagnostics screen, or of an error, is the whole report. Everything
below exists so that such a photo is enough.

## What every failure shows

- A **code** such as `E-TRK-401`: the failure class (catalogue in `src/core/errors.ts`).
- A **ref** such as `ref 7F3K2Q8M`: the trace reference of the operation that failed. Every
  log line of that operation carries it. Eight characters without look-alikes (no O/0, I/1).
- A hint, and the server's own message behind **Details ›**.

## The query line

Diagnostics has one query line. Terms are ANDed; `-term` negates.

| Term | Meaning |
|---|---|
| `lvl:warn` | level at or above (debug, info, warn, error) |
| `comp:tracker,host` | component (logger name) |
| `event:http.*` | event name, `*` wildcard |
| `code:E-TRK-401` | error code; `code:*` any code; `code:E-TRK*` prefix |
| `ref:7F3K2Q8M` | one operation |
| `finding:KEY-12` | lines about one work item |
| `since:2h until:10m` | relative (m, h, d) or local `2026-12-16T10:00` |
| `slow:500` | took at least 500 ms |
| `f.status:401` | a field inside the line |
| `text` | searched in message, event and fields |
| `group:code` | count per code, event, comp, ref, finding, lvl, day, hour, `f.<field>` |
| `limit:200 order:asc` | rows and order |

Components: `app`, `core`, `ipc`, `jobs`, `discover`, `sync`, `documents`, `tracker`, `host`,
`docx`, `review`, `xlsx`, `links`, `ui` (window-side errors), `screens`.

## Playbook: which query for which symptom

| Symptom | Query to type | What to read on the photo |
|---|---|---|
| Anything failed, no idea what | `lvl:error since:1d group:code` | the codes and how often |
| One failed operation (a ref is on screen) | `ref:<ref> order:asc` | the steps in order, the last `.fail` line |
| Listing finds nothing or too little | `comp:discover since:1h` then `event:discover.rejected since:1h` | `scanned`, `matched`, the rejected titles |
| Connection or sign-in problems | `comp:tracker,host lvl:warn since:1h` | `status`, `transport`, the code |
| Slow | `event:http.request slow:2000 since:1d` | paths and durations |
| A work item has no documents | `finding:<KEY> order:asc` | `sync.finding.end` counts, `build.none`, `incomplete_commits` |
| A compare failed | `comp:documents,docx lvl:warn since:1d` | engine, fallback, `E-DOC-*` |
| An export lacks or mislabels changes | `comp:export,docx since:1h order:asc` | each file's items, untied and other-work counts; commits that could not be compared on their own |
| An investigation fails or suggests little | `comp:agent since:1h order:asc` | the version found, `opencode.start`, `opencode.ask` with tools used, errors and `refusals` (quota), `opencode.log` (its own errors), `investigate.model_tested`; asked and usable answers, `replyStart` when none was usable |
| A link is not found in activity | `comp:links since:1h order:asc` | links read, where each led, the code host's answer |
| Reset fails or leaves files | `comp:core,store,ipc since:1h order:asc` | `data.reset` counts, `clear.file_left` with the file and system code, the database message |
| Word problems | `event:compare* comp:docx since:1d` | Word's own message in the fields |
| The window misbehaves | `comp:ui since:1h` | window errors with stack |
| A spreadsheet does not import | `comp:review,xlsx since:1h order:asc` | the header found, items, rows not read, `E-IMP-*` |
| Find commits proposes nothing | `comp:links,host since:1h order:asc` | repositories and paths searched, commits listed |

Pressing a row shows its fields and stack; **Show the whole operation ›** opens its ref.

## Where the logs are

In the data folder (see configuration): `logs/YYYY-MM-DD.jsonl` (every line, one JSON object
each) and `logs/logs.sqlite` (the same lines, what the query line reads). Kept for the number
of days set in Settings.

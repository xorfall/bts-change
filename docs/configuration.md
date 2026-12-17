# Configuration

Everything specific to one installation is set in **Settings** and stored in the data folder,
never in this repository.

## Data folder

`BTS_CHANGE_DATA` if set, else the app's user data folder (Windows: `%APPDATA%\bts-change`).

| File | Content |
|---|---|
| `settings.json` | settings (no secrets) |
| `secrets.json` | access tokens and passwords, encrypted for the current OS account |
| `data.sqlite` | work items, activity, development, document comparisons |
| `artifacts/` | document versions and redlines, named by their SHA-256 |
| `logs/` | logs (see diagnostics.md) |

Copying the data folder to another machine or account loses the secrets (they cannot be
decrypted there); everything else stays readable.

## Settings

| Group | Setting | Notes |
|---|---|---|
| Issue tracker | Base URL, sign-in (token / user and password / none), timeout | |
| | Query | Empty: built from the title prefix. The title pattern filters the hits exactly. |
| | Development source | The development panel's application type(s); usually `stash`. |
| Code host | Base URL, sign-in, timeout | |
| Title pattern | Prefix, document types, separator (`//`), item prefix (`AI-`) | Titles look like `<prefix> <TYPE>//<item prefix><n>[, <n>...]`. "Try a title" checks one. |
| Documents | Globs of document files, globs to ignore | Default `*.docx`, ignoring Word lock files `~$*`. |
| Compare | Word when available / Word / built-in; fall back to built-in; author | Word compare runs through PowerShell and Word's own Compare. |
| Network | System (OS certificates and proxy) / built-in TLS; CA file; verify | Use a CA file only if the server's certificate is not trusted by the OS. |
| Logs | Detail level, days kept | |

## How a document is compared

For every document path the item's own commits changed, the **start version** is the file at
the first parent of the earliest such commit, the **end version** is the file at the latest
such commit. A document the work added is compared against an empty document; one it deleted
against an empty end. If other commits (not linked to the item) changed the same file in
between, the comparison includes their changes and the screen says so with their ids.

## How a review item meets its change

The review spreadsheet holds every item of the project; each row's document type is the
configured type written as a word of its document name (else read from its document number).
An item is cited by the findings whose title lists its number for that type. Its change is the
part of their compared documents that matches the item's section, tried in this order: the
table or figure caption it names ("Tablo 8.3"), the section number ("5.1.2", heading numbers
are recomputed as Word shows them), the heading title. The screen always says which rule
matched, or that nothing did and which changes are nearest.

## Which commits a work item has

Sync links what the tracker's development panel lists, and nothing else. For the rest,
**Find commits…** on the finding's Development tab has three ways; nothing is linked until you
press Link, and a link made there stays through every sync until you press Unlink:

1. **Look in activity**: links to the code host in the item's description, comments and work
   logs (a commit, a pull request's commits, a branch's recent commits). A link must start with
   the code host address in Settings. "Link all" takes the commit and pull request links, not
   branch links nor links whose line names only items of other work items.
2. **Search code host**: recent commits ranked by their message, author, time and files.
3. **Paste a link**: the same links, pasted by you.

After linking, compare the documents again. Find commits stays available, so more can be added
at any time. To take links back, choose the commits you linked (on the review item or in
Development) and press **Unlink**: the links go with every comparison that holds those commits.
The document shows its comparison from before again, or the remaining commits are compared at
once when there is none.

## What an exported change activity holds

**Review items › Export…** writes one Word file per document, from the version before the first
review item's commit to the latest version that holds them all. Every change made by a review
item is a tracked change whose comment, and whose author, is the item's number; no other name
and no date is written.

- Whose change it is: every commit in between is compared on its own, and each change is tied to
  the commits that made it. For a finding of several items, the item whose section (from the
  spreadsheet) holds the change and the items the commit message names decide; when neither
  does, all the finding's items are named.
- Changes made only by other work are in the text without marks; the dialog counts them.
- A change that could not be tied keeps its mark with `AI-?`.
- Work on a branch that is in no common version gets a file of its own.
- Existing files are never overwritten: the new one is named "… (2)".
- Word allows no comment in headers, footers and notes: there only the mark's author names the item.

## Reset

**Findings › Reset…** deletes every finding, review item, imported spreadsheet, hand-made link
and stored document version. Settings, access tokens and logs stay.

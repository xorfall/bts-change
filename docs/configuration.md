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

Sync links, deterministically: the commits and pull requests the tracker's development panel
lists, and the commits named by links to the code host in the item's description, comments and
work logs (a commit link, or a pull request link's commits; not when the link's line names only
items of other work items). Each shows who linked it (Tracker, Message, You). Unlinking a
message link is remembered and the next sync leaves it out.

When those give nothing, **Find commits…** searches further: branch links and doubtful links of
the messages, and the code host's recent commits ranked by their reasons. Nothing found there
is linked until you press Link.

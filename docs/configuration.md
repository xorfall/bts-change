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

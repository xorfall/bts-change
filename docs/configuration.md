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
| `investigation.json` | the latest investigation, until it is started over or discarded |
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
| Title pattern | Prefix, document types, separator (`//`), item prefix (`AI-`), commit message (`<KEY> [<ITEMS>]`) | Titles look like `<prefix> <TYPE>//<item prefix><n>[, <n>...]`. "Try a title" checks one. |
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

## One review item, several findings; one finding, several items

An item shows the changes of every finding whose title cites it, also those in another document.
A finding of another document type counts when the spreadsheet has the number under one type only.

A finding opened for several items does not say which change is whose. Each change is decided by
itself, in this order: your choice; the item whose section holds it (when the commit message names
one of those, that one); the items the messages of the document's commits name; else it stays with
all of them and the screen says it is not told apart. Press the item numbers under a change to
decide; press them again to leave it to the rules. Your choice is kept through later compares as
long as the change's text stays the same, and the export follows it.

## Which commits a work item has

Sync links what the tracker's development panel lists, and nothing else. For the rest,
**Find commits…** on the finding's Development tab has three ways; nothing is linked until you
press Link, and a link made there stays through every sync until you press Unlink:

1. **Look in activity**: links to the code host in the item's description, comments and work
   logs (a commit, a pull request's commits, a branch's recent commits). A link must start with
   the code host address in Settings. "Link all" takes the commit and pull request links, not
   branch links nor links whose line names only items of other work items.
2. **Search code host**: recent commits ranked by their message, author, time and files. The
   **Message** pattern puts matching commits first (or shows only them) and reads the whole
   repository for them, not only the document's history: `<KEY>` is any issue key, `<ITEMS>` one
   or more item numbers, `*` anything, other text is taken as it is. With `<ITEMS>` a message
   counts only when it names an item of the finding. Only the default branch is read.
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
  the commits that made it. The items come from the findings those commits are linked to, decided
  as above; a change that stays with several items names them all (`AI-63, AI-68`).
- A number that means another item in that document is written with its type (`ABC AI-63`).
- Changes made only by other work are in the text without marks; the dialog counts them.
- A change that could not be tied keeps its mark with `AI-?`.
- Work on a branch that is in no common version gets a file of its own.
- Existing files are never overwritten: the new one is named "… (2)".
- A drawing belongs to the work that wrote the texts in its boxes; a picture without text, to the
  work that added (removed) one in the same section. A drawing has one comment, naming every item in it.
- Word allows no comment in headers, footers and notes: there only the mark's author names the item.

## Investigating before an export

Optional, in its own place: **Investigation** lets a local agent (opencode, run without a window)
look into the changes the rules cannot settle: those that stay with several items, those marked
`AI-?`, and those a section or a commit message decided among several items. It can be run as often as you
like before exporting. The latest investigation is kept in `investigation.json` in the data
folder, also when the app closes or is updated; starting over replaces it, **Discard…** and
Reset drop it.

- For each document it gets a folder of plain text files: the spreadsheet's items with comments
  and responses, the work items with description and comments, the commits, the pull requests
  with their descriptions, every change, and the document's newest text. The folder and the
  agent's own conversation are deleted afterwards.
- It may read and search in that folder only. Commands, edits, the web, sub-agents and other
  folders are denied, whatever opencode's own configuration allows.
- It is asked about a few changes at a time (Settings, 8 at first) and writes one answer per line.
  Each answer counts the moment it is written, so nothing decided is lost when a run breaks off.
  An answer that names an item outside the change's candidates is refused and asked for once more.
- While it runs, one line says what the model does and how long ago its last sign was. **Steps**
  shows the inside: its thoughts and its answers word by word as it writes them, the files it
  reads, each refusal; "Show all" opens a whole thought, question or reply.
- "Waiting for the model's first word" means the question was sent and nothing came back: the model
  is queued, reading, or not reachable. A quota refusal looks different: it is shown at once, with
  its reason and the time of the next try. **Test the model** asks one short question and says how
  fast the model answers.
- The run **pauses** and keeps every decision when the provider refuses for its quota (after
  opencode's own five tries, or at once when it asks for a wait longer than 90 seconds), when
  there is no sign of the model for the patience set in Settings, at Stop, or at a failure.
  **Continue** asks only about what is left; the model or its key can be changed first. While the
  model thinks or writes, no time limit counts. opencode's own five minute limits are turned off
  for the provider in use.
- An item's number opens it in Review items; Back returns to the same spot.
- **Suggestions** lists them with the agent's reason. The export takes the ticked ones.
  At first those are ticked that fill what the rules left open; an answer against a rule, and an
  unsure one, wait for you. Your own choices on the review item screen are never replaced by it.
- **Enter item…** on any change takes your own answer (`63`, `AI-63, 68`, `ABC AI-7`). It wins over
  the rule and the agent, goes into the export at once, and stays when you start over. **Agrees**
  lists the changes on which the agent and the rule agree, to enter an item there too.
- Drawings are seen only through the texts in them; a drawing follows its texts.

Settings › Investigation: the program (a name on the PATH or a full path), the model
(`provider/model`, empty for opencode's default), how many changes one question holds, and the
patience with a silent model. The
document's text goes to that model: choose one that is allowed to read it. Tried with
opencode 1.19.6, which runs as a local server on 127.0.0.1 with a new password each time; **Save and test connections** shows the version found.

## Reset

**Findings › Reset…** deletes every finding, review item, imported spreadsheet, hand-made link
and stored document version. Settings, access tokens and logs stay.

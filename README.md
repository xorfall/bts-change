# bts-change

A desktop tool that follows tracked work items from an issue tracker to the changes they made
in Word documents kept in a code host repository.

For every work item whose title matches a configured pattern it keeps:

- the item's fields, components, description (with its tables as rows) and every activity
  (comments, field changes, work logs);
- the development linked to it: commits with their changed files, pull requests;
- for every Word document those commits changed: the start version, the end version, a
  `.docx` that shows the end against the start as **tracked changes**, and the same changes
  as structured items (inserted / deleted / modified paragraphs with their heading, table
  cell, before and after text, word-level edits).

It also imports review-comment spreadsheets (.xlsx) and matches every review item to the work
items by document type and item number, proposes commits for work items the tracker links none
to, and keeps the links made by hand.

It works fully offline against servers on the local network and writes everything it does to
logs that can be queried from the Diagnostics screen.

## Requirements

- Node.js 22 or newer and npm, with access to an npm registry (a mirror is fine).
- Windows for Word-based comparison (Microsoft Word installed). Without Word a built-in
  comparison engine is used; it runs on every platform.
- An issue tracker with a Jira Data Center compatible REST API and a code host with a
  Bitbucket Server compatible REST API, and an access token for each.

## Install and run

```bash
git clone <this repository>
cd bts-change
npm ci
npm start
```

The Electron binary is downloaded on first start. Where GitHub release downloads are not
reachable, point the download at a mirror before the first start (for example a raw proxy of
`https://github.com/electron/electron/releases/download/`):

```bash
set ELECTRON_MIRROR=https://<mirror>/electron/
npm start
```

Then open **Settings**, enter both base URLs and tokens, the title pattern, and press
**Save and test connections**. **Findings › List from tracker** lists the items; **Sync and
compare** fills in the rest.

## Try it without servers

```bash
npm run demo
```

starts local fake servers with sample items, commits and documents and opens the app on a
separate data folder (`.data/demo`).

## Checks

```bash
npm run check      # typecheck and all tests
npm run screens    # renders every screen offscreen (light and dark) into screens/
```

## Where things are

| Path | What |
|---|---|
| `src/core/domain` | Pure models and rules (title pattern, description tables, document ranges) |
| `src/core/application` | Use cases, ports, settings, jobs, the core service |
| `src/core/infrastructure` | Issue tracker and code host adapters, SQLite store, docx engines, HTTP |
| `src/core/observability` | Structured logging, tracing, the Diagnostics query language |
| `src/main`, `src/preload` | Electron main process and the bridge to the window |
| `src/renderer` | The window (React) |
| `docs/` | Configuration, diagnostics guide, UI guide, architecture decisions |

See [docs/configuration.md](docs/configuration.md), [docs/diagnostics.md](docs/diagnostics.md)
and [AGENTS.md](AGENTS.md).

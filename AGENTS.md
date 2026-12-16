# Guide for coding agents

This file is for any coding agent working on this repository, including smaller local models.
Read it fully before changing code. Keep the repository generic: no organisation, product,
customer or server names anywhere in files, commits or tests (tests use `DEMO`, `DOC`,
`Sample Review`, `127.0.0.1`).

## What the app does

Lists work items (findings) from an issue tracker whose title matches a pattern, syncs their
fields, activity and linked development (commits, pull requests), and compares each Word
document they changed, start vs end, as a tracked-changes `.docx` plus structured change
items. Runs offline; its logs are the only window into problems (docs/diagnostics.md).

## Commands

```bash
npm ci                 # install
npm run check          # typecheck + all tests: must pass before any commit
npm test -- tests/unit/domain   # one folder
npm run demo           # the app on fake servers (tools/fake-remote)
npm run screens        # offscreen pictures of every screen into screens/ (look at them after UI changes)
npm start              # the app on real settings
```

## Architecture (dependencies point inwards)

```
src/core/domain          pure: models, title pattern, wiki tables, document ranges, stats
src/core/application     use cases + ports (interfaces) + settings schema + jobs + CoreService
src/core/infrastructure  adapters: tracker/, codehost/, docx/, store/, http/, settings files
src/core/observability   logging, tracing, query language (used by all but domain)
src/core/composition.ts  the ONLY place that picks implementations
src/main                 Electron main: window, IPC (validated), network transport, crash capture
src/preload              exposes window.bts only
src/shared/api.ts        the window <-> main contract (zod schemas + answer types)
src/renderer             React window: screens/, components/, lib/, styles/
```

Rules:

1. `domain` imports nothing but other domain files. `application` imports domain and its own
   ports, never `infrastructure`. A test fails otherwise (tests/unit/architecture.test.ts).
2. New behaviour that talks to the outside world = a port in `application/ports.ts` + an
   adapter in `infrastructure` + wiring in `composition.ts`.
3. The renderer talks to the main process only through `call(method, ...)`
   (src/renderer/lib/api.ts). To add a call: schema in `REQUESTS` and type in `Answers`
   (src/shared/api.ts), handler in src/main/ipc.ts.
4. Settings: add to the zod schema in src/core/application/settings.ts with a default, then a
   field in src/renderer/screens/SettingsScreen.tsx. Secrets go through `SecretStore` only.
5. Database: add a migration to src/core/infrastructure/store/migrations.ts; never edit a
   shipped one.

## Observability rules (the most important part)

- Get a logger per component: `const log = getLogger('<component>')`.
- Wrap every step that can fail or take time in `log.span('<event>', { fields }, async (sp) => ...)`
  and add result counts with `sp.note({...})`. A span writes start/end/fail lines with duration,
  error code and stack automatically.
- A user action or job runs inside `trace(...)` (the job runner and IPC do this for you).
- Failures the user may see are `AppError` with a code from `src/core/errors.ts`. Add a new code
  there when a new failure class appears; never reuse a code for a different meaning.
- Never swallow an error: log it with its code, or return it as a visible state.
- Never log secrets. Tokens are registered with the redactor automatically by the HTTP client
  and the secret store; field names like `token`/`password` are masked.
- When a problem is reported from the offline machine, reply with a Diagnostics query from the
  playbook in docs/diagnostics.md and ask for a photo of the result.

## UI rules

- Design language: the offline kit in src/renderer/styles (tokens.css = semantic tokens for
  light and dark; components.css = kit primitives; app.css = app layout). Use tokens only;
  never write a colour, font or duration literal in a component or in app.css.
- Every state has a shape and a word (`<Mark kind=... label=...>`), never colour alone.
- Every error is shown with `<ErrorNotice>`: code and ref always visible, never cut.
- Unknown or missing data says so ("Not synced", "Not compared"), never shows 0 or blank.
- One level of disclosure; never a disclosure inside a disclosure; no cards inside cards.
- Long lists render virtually (`VirtualRows`); reloading must not move the scroll position.
- Check every UI change with `npm run screens` in both themes and at 1024x640
  (`BTS_CHANGE_WINDOW=1024x640 npm run screens`).
- See docs/ui.md for the screen map and how to add a screen.

## Tests

Vitest. Names read `should <outcome> when <condition>`; Arrange / Act / Assert comments.
Unit tests fake ports; integration tests run adapters against tools/fake-remote. Docx tests
build documents with tests/unit/docx/docxBuilder.ts.

## Commits

Conventional commits (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`), English, one
logical change each.

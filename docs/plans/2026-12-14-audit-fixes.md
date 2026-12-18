# Audit Fixes (2026-12-14) Implementation Plan

> **Executor note:** implement task-by-task with the executing-plans skill (inline, this
> harness's default). Tasks run in order; every task is one RED → GREEN → commit loop
> (§ Task loop). **Stop at Gate G2 — after Task 14 — and report.** Do not start Stage 3
> or Stage 4 until the human partner says "continue".
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** apply the fixes from the 2026-12-14 audit of Nomad CMS so that (a) adding a photo
works on any page and on the Workers Free plan without landing on the wrong image or
overwriting another one, (b) a revoke, a password reset and a sign-out mean what they say,
(c) the CMS never reports success — published, live, saved-for-review — when the work did
not land, and (d) the single-file bundle keeps the daily cron the main build has.

**Source:** the combined audit report of 2026-12-14 (two independent reviews, 20 findings,
deduplicated). Reference reproductions — tests that PASS on the buggy code and print the
evidence — were written outside the repo:
`/tmp/nomad-audit-2026-12-14/scratch/audit-frontend.test.ts` (cases T1–T9) and
`/tmp/nomad-audit-2026-12-14/scratch/audit.backend.test.ts` (cases B1–B7). They exist only
on the auditor's machine and may be gone; every case a task needs is restated inside that
task. Read them if present. Never copy them with the shell — port the cases into the repo's
test files with inverted expectations.

**Baseline (measured 2026-12-14, `main` = fa6f749, clean tree):** typecheck 0 errors;
backend 22 files / 273 tests; frontend 23 files / 168 tests; `dist-single/nomad-cms.worker.js`
748,523 bytes (budget 819,200). None of the bugs below is caught by this suite.

**Tech Stack:** TypeScript (strict) on Cloudflare Workers (WebCrypto, KV), React 19 frontend,
Vitest (backend Node env, frontend jsdom), existing `vi.stubGlobal('fetch', …)` + in-memory
`mockKv()` harnesses. This plan is self-contained; the executor needs nothing else.

## Global Constraints (binding)

- **Precondition (STOP if unmet):** `git status --short` shows nothing except this plan file.
  Do not stash, revert or build on top of someone else's changes.
- Work on a new branch `fix/audit-2026-12-14` created from `main` (fa6f749), in a worktree or
  the checkout — never on `main`. Commit per task. **No `git push`, no deploy, no `wrangler`
  command against the real account, no request to the live site.** Merge/push/deploy stay
  with the human partner.
- **This plan file travels with the branch:** if you work in a worktree, bring the plan in
  with your file tools and commit it first (`docs: audit fix implementation plan`).
- TDD: write the failing test, run it, **watch it fail**, implement, watch it pass. No
  implementation before a watched red. A fix without a test that failed first is not done.
- No new dependencies. No Node-only APIs in `packages/backend/src/**` (Workers runtime:
  WebCrypto `crypto.subtle`, `fetch`, `atob`/`btoa`, `TextEncoder`/`TextDecoder`). Tests may
  use Node.
- **Comments are not decisions.** Several behaviors fixed here are described in code comments
  as plain mechanism or on a false premise (the same-name overwrite, undo keeping queued
  files, the cookie's `Secure` rule, last-write-wins on client records). § Decisions overrides
  every such comment; rewrite the comment to state the new rule.
- All existing tests stay green. A test may change only where a task's acceptance criteria
  require it, and each changed assertion is listed in the ledger with the reason.
- EN/FR parity for every user-facing string (both blocks of
  `packages/frontend/src/i18n/messages.ts`; both are typed `Messages`).
- Secrets hygiene: never read or print `packages/backend/.dev.vars` or any `.env*` file. Test
  fixtures use dummy values (`gho_dummy-…`, `ghr_dummy-…`) sourced from helper functions —
  a security scanner in this environment trips on literal `accessToken:` / `refreshToken:`
  lines. No token value may appear in error messages, `console.*` output or API responses.
  If a commit is blocked by a security scanner, **do not bypass it** (`--no-verify`, policy
  edits): stop and report.
- KV write discipline: no new per-request writes except where a task names one.
- Single-file bundle budget: `dist-single/nomad-cms.worker.js` ≤ **819200 bytes** (800×1024);
  `build:single`, `smoke:single`, `dryrun:single` must pass at every gate.
- Commands: root `npm run typecheck`, `npm test`; a single backend file with
  `npx vitest run <path>` from `packages/backend`; a single frontend file from
  `packages/frontend`.
- Commit message style matches history: `fix(editor): …`, `fix(auth): …`, `test(…): …`,
  `docs: …`.
- You may decide implementation details inside a task's acceptance criteria. Anything that
  changes scope, acceptance criteria, a § Decisions entry, or the task order: stop and report.
  Every deviation gets a ledger line `Ruling: <what> — <why> — <cost if wrong>`.

## Task loop

For every task:

- [ ] Read the task block (it is the brief: files, evidence, required behavior, tests).
- [ ] Write the task's tests. Run them. **Expected:** the new tests FAIL for the reason the
  task describes (the bug), not for a typo or a missing import.
- [ ] Implement. Run the task's tests until green, then `npm run typecheck` and `npm test`.
  **Expected:** 0 type errors; all tests pass.
- [ ] Append to the ledger (`.plan-workspace/2026-12-14-audit-fixes.md/progress.md`):
  `Task <N>: complete (commits <base7>..<head7>, tests: <command> → <result>)`, plus any
  `Ruling:` lines, and commit.

## Decisions (final — the owner's, made on the auditor's recommendation)

| # | Decision | Reverses / replaces |
| --- | --- | --- |
| D1 | Session records are stored under `SHA-256(token)`. No dual read: sessions issued before this change are invalid after deploy (everyone signs in again once). | `session.ts` key layout |
| D2 | The encryption key stays optional (self-provisioning keeps working for existing instances); the docs stop promising what self-provisioning cannot deliver; the installer sets a generated key for new instances; the Worker warns once per isolate on a self-provisioned key. | README.md:116 wording |
| D3 | A revoke, a delete or a password reset must survive a concurrent client login. | last-write-wins on the whole client record (`ClientStore.update`, clients.ts:108-115) |
| D4 | An upload never overwrites a different image. | repositories.ts:993 "must REPLACE the blob" |
| D5 | Undo restores the queued-photo state together with the document. | editorState/index.ts:325-327 "Undoing a document change does not discard queued files" |
| D6 | The large-repository tree limit (`repo_too_large`) stays as it is. | — (out of scope) |
| D7 | Photo uploads are limited to **1 MiB** (Free-plan CPU budget, evidence in Task 1); HTML pages keep their 10 MiB limit. No override knob this round. | `MAX_IMAGE_BYTES` = 10 MiB |
| D8 | The first run covers Stage 1 + Stage 2 only; it stops at Gate G2. | — |
| D9 | Oversize photos are shrunk in the browser at save time; `MAX_IMAGE_BYTES` stays 1 MiB. | Out-of-scope line 132 (the human partner moved the boundary, 2026-12-15) |

If code makes a decision impossible, stop and report — do not substitute your own.

## Review Focus

Failure modes the fixes imply; each is pinned to tests in the owning task.

1. **Queued file follows the wrong image / save stuck forever** (insert, delete, undo).
   → Task 4 (T1, T2, T3, T4, T4b).
2. **Photo broken on a page below the repository root.** → Task 2 (T8).
3. **Photo upload dies with Cloudflare error 1102 on the Free plan.** → Task 1.
4. **Upload replaces an image used elsewhere; two same-named photos collapse into one
   file.** → Task 3.
5. **One-word edit injects `<br>`; whitespace handling loses or changes rendering.** → Task 5.
6. **Path traversal on the contents route reaches any GitHub API endpoint with the admin
   token.** → Task 7 (B1).
7. **Revoke undone by a login in flight; password reset leaves old sessions; legacy client
   sessions skip the re-check; preview route accepts revoked sessions.** → Task 8 (B4, B7).
8. **Session token readable from KV key names; anonymous requests spend KV quota; logout
   spends a delete per request.** → Task 9 (B5).
9. **Cookie dropped over http://localhost.** → Task 10.
10. **Approved change merged but never published / client commit orphaned / any PR number
    accepted.** → Task 11.
11. **"Live" shown before the build finished; partial platform failure invisible; polling
    cost.** → Task 12.
12. **Token refresh reverted by a concurrent status write.** → Task 13.
13. **Whole-file rewrite drops comments and reformats the page.** → Task 15 (T6).
14. **Secret hygiene and the bundle budget** — every task.

## Out of scope (boundaries — only the human partner moves them)

- The large-repository tree limit (D6); MiniMax's "ask the contents endpoint for one path".
- Vercel-direct saves relying on sha-less manifest entries (needs a live Vercel check).
- A global anonymous rate limit on public routes (a Cloudflare WAF rule is the right layer).
- Client-side image compression; migrating photos already saved with root-relative paths.

  > **Revision 2026-12-15 (the human partner moved this boundary — supersedes
  > the scope line above; the superseded text stays verbatim for the
  > record).** Client-side image compression has moved INTO scope as
  > Task 21 (Stage 3) under decision **D9**: oversize photos are shrunk in
  > the browser at save time; `MAX_IMAGE_BYTES` stays 1 MiB. The rest of the
  > line stands unchanged: migrating photos already saved with
  > root-relative paths remains out of scope.
- Merging, pushing, deploying, and purging production KV (operator notes in the last section).

## Stages and gates

| Stage | Tasks | Gate |
| --- | --- | --- |
| 1 — photos and text (the pipeline people use most) | 1–6 | G1: full verification commands, then continue |
| 2 — security and truthfulness | 7–14 | **G2: full verification + fresh-context review of the branch, then STOP and report** |
| 3 — should-fix remainder | 15–19 | on "continue" only; G3: full verification, then continue |
| 4 — dead code and hygiene | 20 | G4: full verification + fresh-context review, final report |

---

## Stage 1 — photos and text

### Task 1: Upload CPU budget — native base64 and a Free-plan photo limit

**Files:**
- Create: `packages/backend/src/core/encoding.ts`
- Modify: `packages/backend/src/services/github/client.ts:627-634` (`encodeBase64Bytes`),
  `packages/backend/src/services/auth/crypto.ts:22-30` (`bytesToBase64`)
- Modify: `packages/shared/src/path.ts:41`, `packages/backend/src/routes/repositories.ts`
  (size gates at :662, :677, :854, :879, :884 and the three "10 MiB" messages),
  `packages/backend/src/services/github/client.ts:329-338` (page read cap)
- Modify: `packages/frontend/src/features/editor/ElementEditor.tsx:104-111`,
  `packages/frontend/src/i18n/messages.ts:455, :814` (`editor.imageTooLarge`)
- Docs: `README.md` (FAQ "How much does it cost?"), `docs/self-hosting.md:232-233`
- Tests: `packages/backend/src/services/github/client.test.ts`,
  `packages/backend/src/routes/repositories.test.ts`,
  `packages/frontend/src/features/editor/ElementEditor.test.tsx`

**Problem (evidence).** The Worker base64-encodes the whole photo in JavaScript before the
GitHub call. Measured on the local workerd runtime (wrangler 4.124.0, compatibility date
2026-08-20, 1 ms timer): the current loop encoder costs 5 ms at 100 KB, **13 ms at 300 KB**,
41 ms at 1 MiB, 84 ms at 2 MiB, 448 ms at 10 MiB. The Workers Free plan allows 10 ms of CPU
per request, so a photo above roughly 200 KB already spends the whole budget on encoding
and dies with Cloudflare error 1102. The runtime
does expose `Uint8Array.prototype.toBase64` (confirmed on local workerd): the whole JS path
with it — multipart parse + copy, encode, `JSON.stringify` — costs ≈5 ms at 1 MiB, ≈8 ms at
2 MiB, ≈11 ms at 3 MiB, ≈38 ms at 10 MiB.

**Required behavior.**
1. `core/encoding.ts` exports `bytesToBase64(bytes: Uint8Array): string`: uses
   `bytes.toBase64()` when it is a function, otherwise the existing chunked-`btoa` loop.
   Both paths produce standard base64 with padding, no line breaks. `client.ts` and
   `crypto.ts` both use it (crypto keeps exporting its name).
2. `MAX_IMAGE_BYTES` becomes `1024 * 1024` (D7). A new `MAX_PAGE_BYTES = 10 * 1024 * 1024`
   keeps today's page limit: the save route's declared-length and byte gates and the
   `readFile` raw-read cap switch to it. Image gates keep `MAX_IMAGE_BYTES`.
3. No hard-coded size in messages: the three upload-route 413 messages are built from the
   constant (`Image must be 1 MiB or smaller`); `editor.imageTooLarge` EN/FR says 1 MiB /
   1 Mio. Grep for other "10 MiB"/"10 Mio" user-facing copy and fix it.
4. Docs state the limit and the reason (Workers Free plan CPU budget), and how a Paid-plan
   operator raises it (edit `MAX_IMAGE_BYTES`, rebuild).

**Tests (write first, watch them fail).**
- `client.test.ts` — `uploadImage` sends a `content` equal to
  `Buffer.from(bytes).toString('base64')` for a 1 MiB buffer, both with the native method
  present and with `Uint8Array.prototype.toBase64` temporarily set to `undefined`
  (restore in `finally`): the two outputs are identical.
- `repositories.test.ts` — a 1 MiB + 1 byte upload → 413 `file_too_large`, message mentions
  "1 MiB"; a page save with 5 MiB of HTML passes the size gates (not 413).
- `ElementEditor.test.tsx` — picking a 1 MiB + 1 byte file shows `imageTooLarge` and never
  calls the upload callback.
- `path.test.ts` — `MAX_IMAGE_BYTES === 1048576`, `MAX_PAGE_BYTES === 10485760`. (The
  existing assertion `MAX_IMAGE_BYTES === 10 * 1024 * 1024` at `path.test.ts:64` encodes the
  old limit and changes here — list it in the ledger.)

**Commit:** `fix(upload): native base64 and a Free-plan photo size limit`

---

### Task 2: Photos on pages inside a folder — paths relative to the page

**Files:**
- Modify: `packages/shared/src/path.ts`
- Modify: `packages/frontend/src/services/editorState/index.ts:416-436` (save phase 2),
  `packages/frontend/src/features/editor/ElementEditor.tsx:171-187` (existing-image picker),
  the wiring in `packages/frontend/src/features/editor/EditorView.tsx`
- Tests: `packages/backend/src/path.test.ts`,
  `packages/frontend/src/services/editorState/editorState.test.ts`,
  `packages/frontend/src/features/editor/ElementEditor.test.tsx`

**Problem (evidence, case T8).** Every upload lands in `images/<name>` at the repository
root and the API answers with that repository path. The editor writes it verbatim into the
`src`: on `blog/post.html` the commit is `<img src="images/cat.jpg">`, which the browser
resolves to `/blog/images/cat.jpg` — a file that does not exist. The existing-image picker
writes the same root-relative path. The preview breaks the same way (its base is the page's
folder).

**Required behavior.**
1. Add to `packages/shared/src/path.ts`:
   `toPageRelativePath(repoPath: string, pagePath: string): string` — the relative path from
   the page's folder to a repository-relative asset. Rules: one `../` per folder level of
   the page; no leading `./`; a root page returns `repoPath` unchanged; `repoPath` that is
   absolute (`/…`) or a URL (`http:`, `https:`, `data:`) is returned unchanged.
   Examples: (`images/cat.jpg`, `index.html`) → `images/cat.jpg`;
   (`images/cat.jpg`, `blog/post.html`) → `../images/cat.jpg`;
   (`images/cat.jpg`, `blog/2026/post.html`) → `../../images/cat.jpg`;
   (`blog/img/a.png`, `blog/post.html`) → `img/a.png`.
2. `save()` phase 2 writes `toPageRelativePath(path, this.pagePath)` as the `src`.
3. The existing-image picker applies the same conversion (one place: a controller action
   such as `pickImage(elementId, repoPath)`, or a shared frontend helper used by both
   picker and save). A `src` typed by hand into the src field is written verbatim
   (unchanged).
4. Nothing else in the committed file changes.

**Tests.**
- `path.test.ts` — the four examples plus the absolute/URL passthrough and a page path with
  no folder.
- `editorState.test.ts` — page `blog/post.html`, upload answers `images/cat.jpg` → the
  committed tag is `<img src="../images/cat.jpg" alt="hero">`, and
  `new URL(src, '<raw base>/blog/').pathname` ends with `/raw/images/cat.jpg`; the same
  upload on `index.html` commits `src="images/cat.jpg"`; on `blog/2026/post.html` it
  commits `../../images/cat.jpg`.
- `ElementEditor.test.tsx` — choosing `images/old.png` in the picker on a `blog/post.html`
  page replaces the src with `../images/old.png`; on a root page with `images/old.png`.

**Commit:** `fix(editor): write photo paths relative to the page being edited`

---

### Task 3: An upload never overwrites a different image

**Files:**
- Modify: `packages/shared/src/path.ts` (a suffix helper),
  `packages/backend/src/services/github/client.ts` (blob sha helper),
  `packages/backend/src/routes/repositories.ts:840-1025` (upload route — the review-branch
  block :932-991 and the default-branch block :993-1021 are near-duplicates: factor them
  into one helper used by both),
  `packages/backend/src/services/deploy/vercelDirect.ts:188` (`uploadImage`)
- Tests: `packages/backend/src/path.test.ts`,
  `packages/backend/src/services/github/client.test.ts`,
  `packages/backend/src/routes/repositories.test.ts`,
  `packages/backend/src/routes/vercelDirect.test.ts`

**Problem.** Uploads keep their file name and always target `images/<name>`. When that path
exists, the route looks up its sha so the PUT overwrites it (comment at :993: "A re-upload
with the same filename must REPLACE the blob"). Upload `photo.jpg` while `images/photo.jpg`
is used on another page and that page now shows the new picture. Two different photos both
named `photo.jpg` in one save collapse into one file; the first is gone.

**Required behavior (D4).**
1. New helper `gitBlobSha(bytes: Uint8Array): Promise<string>` — hex SHA-1 over
   `blob <byteLength>\0` + bytes (WebCrypto).
2. One helper plans the upload for a given ref (today's tree lookup and error narrowing stay):
   - path absent → upload to `images/<name>`, no sha;
   - path present and its blob sha equals the upload's sha → **no upload**: answer 201 with
     the existing asset (`path`, `size`, `sha` from the tree item); no commit is created;
   - path present with a different sha → upload to `images/<base>-<n>.<ext>` with the
     smallest `n ≥ 2` that is absent in the tree; no sha.
3. If GitHub answers 422 to the PUT (the path appeared between tree read and write — two
   same-named files in one save), retry with the next free suffix; at most three attempts,
   then surface the error as today.
4. The response's `image.path` is the path actually written.
5. Same rule on the review branch (against that branch's tree).
6. Vercel-direct store: when a same-named file already exists, use the suffix (no sha to
   compare there).
7. Rewrite the comment at :993.

**Tests.**
- `client.test.ts` — blob sha vectors: `''` → `e69de29bb2d1d6434b8b29ae775ad8c2e48c5391`;
  `'hello world\n'` → `3b18e512dba79e4c8300dd08aeb37f8e728b8dad`;
  `'what is up, doc?'` → `bd9dbf5aae1a3862dd1526723246b20206e5fc37`.
- `path.test.ts` — `photo.jpg` → `photo-2.jpg` → `photo-3.jpg`; names with several dots
  (`a.b.png` → `a.b-2.png`).
- `repositories.test.ts` (tree stub holding `images/photo.jpg` with a known sha):
  different content → PUT to `images/photo-2.jpg` with no `sha` in the body; `photo-2.jpg`
  also taken → `photo-3.jpg`; identical content → no PUT, 201, path `images/photo.jpg`;
  first PUT answers 422 → retried as the next suffix; the same three cases on a
  review-mode session target the branch tree.
- `vercelDirect.test.ts` — same-named upload gets the suffix.

**Commit:** `fix(upload): never overwrite a different image with the same file name`

---

### Task 4: A queued photo follows its own image (stable element identity)

**Files:**
- Modify: `packages/frontend/src/services/htmlParser/parser.ts` (`EditableElement`,
  `parse`, `apply`, `toEditableDocument` :747-780),
  `packages/frontend/src/services/editorState/index.ts:175-184, :268-348, :371-436`,
  and the component wiring if a signature changes
- Tests: `packages/frontend/src/services/htmlParser/parser.test.ts`,
  `packages/frontend/src/services/editorState/editorState.test.ts`

**Problem (evidence).** Queued files are keyed by `element.id`, and ids are position-based
selectors (`el--html > body > div > img:nth-of-type(2)`, parser.ts:765). Any structural edit
renumbers them. Reproduced on the real controller:
- T1 — insert an image, pick a file, delete that image, save → `saveError: "Element not
  found."`, and every retry fails the same way. Only a page reload (losing all unsaved
  edits) escapes.
- T2 — insert, pick a file, press undo, save → the same stuck save, and the photo was
  uploaded to the repository anyway.
- T3 — pick a file, then choose an existing image from the list → on save the earlier file
  wins (committed `images/cat.jpg` although the row showed `images/old.png`).
- T4 — queue a file for a new image, then insert one more image next to a sibling → the
  photo lands on **another** image (committed `<img src="images/cat.jpg" alt="B">`).
- T4b — queue a file for an image, then insert one more image beside it → after filling
  every placeholder the save still ends in `"Element not found."` with zero commits.

**Required behavior (D5).**
1. `EditableElement` gains `uid: string`: an identity that does not depend on position.
   - `parse()` assigns a fresh uid to every element; uids are unique within a document.
   - `apply()` mutates one DOM in place and then re-lists the elements: every element that
     is the **same DOM node** as before the edit keeps its uid; every new node (an inserted
     element, the fresh image inside a cloned wrapper unit) gets a fresh uid.
   - `id` stays the selector-based lookup key for `EditOperation.elementId` (unchanged).
2. The controller keys `pendingImageUploads`, `committedImagePaths` and the save-blocker
   lookups by uid. `registerImageUpload(elementId, file)` resolves the element's uid at call
   time; registering a file for an element replaces any earlier queued file and any
   committed path for that element.
3. Undo snapshots carry **copies of both queues**, so undo restores the queued-photo state
   of the moment before the undone edit.
4. After any edit, entries whose uid is no longer in the document are dropped from the
   current queues (they still live in the snapshot).
5. Save never throws on a stale entry: phase 1 skips entries whose element is gone; phase 2
   finds each element's current `id` by uid.
6. A manual `replace-image` through `applyEdit` (picker or typed src) cancels that element's
   queued file and committed path — the later choice wins.
7. Rewrite the comment at `editorState/index.ts:325-327`.

**Tests.**
- `parser.test.ts` — uids are unique after `parse`; a uid survives a text edit, a src edit,
  a sibling insert, and the delete of a sibling; an inserted element's uid differs from
  every existing one; the fresh image inside a cloned wrapper unit gets a fresh uid while
  every other element keeps its own.
- `editorState.test.ts` (each was reproduced as failing on the old code):
  - T1 inverted: insert, pick, delete → `save()` succeeds with `saveError === null` and
    **zero** uploads. Insert, pick, delete, undo → save uploads the file once and commits it
    (the undo brought the queued file back).
  - T2 inverted: insert, pick, undo → save succeeds, zero uploads, no new image committed;
    insert, pick, undo, redo-by-inserting-again is a fresh element with no queued file.
  - T3 inverted: pick a file, then `replace-image` with `images/old.png` → save commits
    `images/old.png`, zero uploads.
  - T4 inverted: gallery `a.png`, `b.png`; insert below B, pick `cat.jpg`; insert above B,
    pick `dog.png` for the new row → committed order is `a.png`, `dog.png`, `b.png`,
    `cat.jpg`; `<img src="b.png" alt="B">` is untouched.
  - T4b inverted: first save is blocked with `placeholder_image` (unchanged); after picking
    a file for the new image the save commits once: the original image gets `cat.jpg`, the
    inserted one `dog.png`; `saveError === null`; `savePage` called exactly once.
  - Stale entry: an entry whose uid is absent from the document is skipped, not thrown.

**Commit:** `fix(editor): keep queued photos attached to their own image`

---

### Task 5: Text edits no longer inject line breaks

**Files:**
- Modify: `packages/frontend/src/services/htmlParser/parser.ts:514-533` (`editText`),
  `:718-736` (`elementToText`)
- Tests: `packages/frontend/src/services/htmlParser/parser.test.ts`,
  `packages/frontend/src/services/editorState/editorState.test.ts`

**Problem (evidence, case T5).** The textarea shows the element's raw text, including the
source's own line breaks and indentation (the value is
`"\n    Welcome to our studio. We make things\n    with care and ship them worldwide.\n  "`),
and `editText` turns every `\n` into `<br>`. Fixing one word commits
`<p><br>    Welcome to our studio. We craft things<br>    with care and ship them worldwide.<br>  </p>`.

**Required behavior.**
1. `elementToText` distinguishes two kinds of element:
   - **Whitespace-preserving** — tag `pre`, `listing`, `plaintext`, `xmp`, `textarea`, or the
     element's own `style` attribute sets `white-space` to `pre`, `pre-wrap`, `pre-line` or
     `break-spaces`: text unchanged (today's behavior).
   - **Whitespace-collapsing** (everything else): the text as a browser renders it — every
     run of whitespace (space, tab, LF, CR, FF) becomes one space; whitespace next to a
     `<br>` is removed; and for tags that are block-level by default (`p`, `div`, `h1`–`h6`,
     `ul`, `ol`, `li`, `blockquote`, `section`, `article`, `aside`, `header`, `footer`,
     `main`, `nav`, `figure`, `figcaption`, `dl`, `dt`, `dd`, `td`, `th`, `caption`,
     `address`, `details`, `summary`, `fieldset`, `legend`, `dialog`) leading and trailing
     whitespace is trimmed. Inline editable elements keep their edge spaces (they are
     significant there). `<br>` still shows as `\n`.
2. `editText`: whitespace-collapsing elements keep `\n` → `<br>` (unchanged);
   whitespace-preserving elements get a single text node with real newlines (a `<br>` inside
   `<pre>` would render as an extra line break).
3. `apply()`: an `edit-text` whose value equals the element's current `textContent` is a
   no-op — `sourceHtml` stays byte-identical.
4. Author style sheets that set `white-space` on other elements are not detectable here;
   note that limitation in the code comment.

**Tests.**
- `editorState.test.ts` — T5 inverted: after the one-word edit the committed paragraph
  contains **zero** `<br>` and reads "We craft things"; the file outside the `<p>` is
  byte-identical to the source.
- `parser.test.ts` —
  - typed newline: value `Line one\nLine two` on a `<p>` → `<p>Line one<br>Line two</p>`;
  - existing break survives exactly once: `<p>Line one<br>Line two</p>` → text
    `Line one\nLine two`; editing `two`→`three` → `<p>Line one<br>Line three</p>`;
  - no-op edit on a source-wrapped paragraph leaves `sourceHtml` byte-identical;
  - `<pre>` keeps every space and newline, and a typed newline becomes a real newline (no
    `<br>`);
  - inline edge spaces survive: `<p>Read <a data-editable href="x"> this </a> now</p>`;
  - block trim: `<p>\n  Hello world\n</p>` → `Hello world`.

**Commit:** `fix(editor): edit text as the browser shows it, without injecting line breaks`

---

### Task 6: Replacing a responsive image drops its stale `srcset`

**Files:** `packages/frontend/src/services/htmlParser/parser.ts:535-549` (`replaceImage`);
tests `packages/frontend/src/services/htmlParser/parser.test.ts`.

**Problem (evidence, case T7).** `replaceImage` only sets `src`. After choosing a new image
the tag reads `<img src="images/cat.jpg" srcset="photo.jpg 1x, photo@2x.jpg 2x">` and the
browser keeps showing the **old** picture from `srcset`.

**Required behavior.** When `replace-image` sets a different non-empty src, remove the
element's `srcset` and `sizes` attributes (they describe variants of the old image; the new
one has none). A replace with the same value as the current src changes nothing.

**Tests.** T7 inverted: after the replace the tag has no `srcset` and no `sizes`, and
`src="images/cat.jpg"`; a replace with the unchanged src leaves `sourceHtml` byte-identical;
clearing the src (empty value) leaves the other attributes untouched.

**Commit:** `fix(editor): drop stale srcset when an image is replaced`

- [ ] **Gate G1:** run § Verification. **Expected:** all pass, bundle ≤ 819,200 bytes.
  Continue to Stage 2.

---

## Stage 2 — security and truthfulness

### Task 7: Contents route — path traversal (case B1)

**Files:**
- Modify: `packages/shared/src/path.ts` (new `safeListingPath`),
  `packages/backend/src/routes/repositories.ts:420-459` (contents route; the hole is :428),
  `packages/backend/src/services/github/client.ts:278-296, :299-371, :383-462` (path-taking
  methods)
- Tests: `packages/backend/src/path.test.ts`,
  `packages/backend/src/routes/repositories.test.ts`,
  `packages/backend/src/services/github/client.test.ts`

**Problem (evidence).** `contentPath = segments.slice(3).map(decodeSegment).join('/')` is
never validated (:428); the client then builds
`/repos/<owner>/<repo>/contents/<path>`. Reproduced with a **locked client session** (a real
router, an in-memory KV, a fetch stub that normalizes URLs the way `fetch` does):
`GET /api/repositories/octocat/site/contents/%2E%2E/%2E%2E/%2E%2E/%2E%2E/user/repos` → the
Worker called `https://api.github.com/user/repos` with the **admin's** token and returned
200 with the names of the admin's private repositories. The sibling routes `raw` and `pages`
reject the same input (they validate).

**Required behavior.**
1. `safeListingPath(path: string): string | null` in shared — a repository path for
   **listing**: rejects empty segments, `.` and `..`, backslashes, absolute paths and control
   characters; hidden segments (a leading dot) stay listable (admins browse them today).
   The empty path (the repository root) is handled by the caller, not by the helper.
2. The contents route validates the decoded path and answers
   `jsonError('invalid_path', 'Path not found', 404)` when invalid.
3. Defense in depth in `GitHubClient`: `listContents`, `readFile`, `readRawFile`, `writeFile`
   and `uploadImage` reject an unsafe path **before any `fetch`** with a typed error the
   routes map to 400 `invalid_path`. No caller can pass traversal through any more.
4. Sweep (ledger table): for every route module in `packages/backend/src/routes/` and every
   service under `services/`, list each request-derived value that reaches an upstream URL
   and the validation applied. Owner and repository are already guarded by
   `isValidOwnerRepo` in the repositories, clients, deploy and review routes; the sweep is
   about every other value — paths, project names, numbers, ids. Any gap found gets the same
   treatment in this task, with a test.

**Tests.**
- `repositories.test.ts` — B1 inverted with the B1 harness: the attack path → 404
  `invalid_path`, and the recorded fetch URLs contain nothing outside
  `https://api.github.com/repos/octocat/site/`. Variants that must all be rejected:
  `..`, `%2E%2E`, `a/../../b`, `..%2F..`, `%5C..`, `a//b`, a trailing `/a/`, `%00`.
  `%252E%252E` (double-encoded) may pass — it names a literal file — and must reach GitHub
  re-encoded, not as `..`.
- Controls stay: `raw` and `pages` with the same input → 404; a normal contents listing → 200.
- `client.test.ts` — `listContents('o', 'r', '../../user/repos')` rejects without calling
  `fetch`; same for `readFile`, `readRawFile`, `writeFile`, `uploadImage`.

**Commit:** `fix(api): reject traversal in repository paths on every route to GitHub`

---

### Task 8: Durable revoke, password reset that signs sessions out, fail-closed client sessions

**Files:**
- Modify: `packages/backend/src/services/auth/clients.ts:108-126`,
  `packages/backend/src/routes/clients.ts:172-193, :229-235`,
  `packages/backend/src/routes/auth.ts:471-512, :595-606`,
  `packages/backend/src/routes/repositories.ts:91-95, :117-127`,
   `packages/backend/src/routes/deploy.ts:72-91`,
  `packages/backend/src/routes/preview.ts:80-87`
- Tests: `packages/backend/src/services/auth/clients.test.ts` (create),
  `packages/backend/src/routes/clients.test.ts`, `packages/backend/src/routes/auth.test.ts`,
  `packages/backend/src/routes/repositories.test.ts`,
  `packages/backend/src/routes/deploy.test.ts`, `packages/backend/src/routes/preview.test.ts`

**Problem (evidence).**
- B7 — every change to a client record reads it, merges a patch and writes it back
  (`ClientStore.update`). The admin revokes while that client is signing in: reproduced →
  login answers 200 with a fresh session and the record ends up `revoked: false`. The access
  is active again and nothing on screen says the revoke failed.
- B4 — `POST /:id/reset-password` changes the hash only: the session issued before the reset
  still answers 200 on repository routes.
- `/api/preview` accepts any session without re-reading the client record; and every other
  re-check runs only `if (session.clientId)`, so a client session without a client id skips
  it on every route.

**Required behavior (D3).**
1. A per-access **guard record** `client-guard:<clientId>` =
   `{ revoked?: true; sessionsValidFrom?: <ISO time> }`, written **only** by
   `POST /:id/revoke`, `POST /:id/reset-password` and `DELETE /:id`; removed when an access
   is created. Never written by login, lockout counters, token refresh, or the
   language/approval toggles.

   > **Revision 2026-12-15 (post-G2 review, commit a2bd8a5 — supersedes the
   > single-key layout above; the superseded text stays verbatim for the
   > record).** The guard record is TWO keys, one per field:
   > `client-guard:<clientId>` = `{ revoked?: true }` and
   > `client-sessions:<clientId>` = `{ sessionsValidFrom?: <ISO time> }`.
   > One shared key had a race of its own: a revoke and a reset in flight
   > together could each write a whole-key put that drops the other's
   > field. Under the two-key layout each field has exactly one writer
   > (revoke/delete for `revoked`, reset-password for `sessionsValidFrom`),
   > `setGuard` reads nothing, `update()` no-ops under the revoked marker,
   > `getWithGuard()` batches the three reads, `create()` clears BOTH
   > keys, and `delete()` writes the guard before removing the record.
   > Items 2–7 are unchanged in behavior — "the guard" below means the
   > two keys read together — and item 7's accepted ~60 s KV-visibility
   > residual stands exactly as written (the fix kills permanent
   > resurrection by a stale write-back, not transient staleness).
2. `ClientStore.get()` merges the guard (`revoked` is true when either says so); `list()`
   likewise. `ClientStore.update()` writes nothing and returns null when the guard says
   revoked.
3. One shared helper decides whether a client session is valid, and every route family uses
   it. A client session is valid only if: `session.clientId` is present (a client session
   without one is treated as signed out), the record exists, it is not revoked (record or
   guard), and `session.createdAt` is not earlier than `guard.sessionsValidFrom`.
   Used at: `repositories.ts` `resolveSession`, `auth.ts` `/session`, `deploy.ts`
   `resolveSession`, and `preview.ts` (new — today it has no re-check at all).
   `resolveReviewMode` must keep treating a guarded access as revoked.
4. `reset-password` sets `sessionsValidFrom` to now.
5. `DELETE /:id` writes the guard and deletes the record, so a login in flight cannot
   resurrect a deleted access.
6. Document why revocation must not live only in the record: a note on
   `ClientStore.update()` (its doc comment describes the read-modify-write as a plain
   mechanism) and one sentence at `auth.ts:84-100`, which records last-write-wins on client
   records as accepted for the lockout counter — the same mechanism is what undoes a revoke.
7. Accepted residual (ledger): Cloudflare KV is eventually consistent. For up to about
   60 seconds after a revoke, a login reading stale data may still succeed and write back
   `revoked: false`; once the guard is visible the access is revoked again and its session
   is rejected on its next request. A strongly consistent revoke would need a Durable
   Object — out of scope.

**Tests.**
- `clients.test.ts` (service) — `get` reports revoked once the guard exists even if the
  record says otherwise; `update` writes nothing when guarded; `list` merges.
- `auth.test.ts` — B7 inverted, two models of staleness: (i) the login's read returns the
  pre-revoke copy of the record → 401 `revoked`, and no write to `client:<id>`; (ii) the
  write-back does land with `revoked: false` → `GET /api/clients` lists the access as
  revoked and its session is rejected (401) on `/api/repositories/octocat/site`.
- B4 inverted: after `reset-password` the old client cookie gets 401 on
  `/api/repositories/octocat/site` and `data: null` from `/api/auth/session`; a login with
  the new password works and its session is accepted.
- Legacy: a client session without `clientId` → 401 / `null` on repositories, auth, deploy
  and preview routes.
- `preview.test.ts` — a revoked access's session → 401; a deleted access's session → 401;
  an admin session → unchanged.
- Creating an access whose id was deleted before works (the guard is cleared).

**Commit:** `fix(auth): make revoke and password reset stick, and fail closed for client sessions`

---

### Task 9: Session keys, anonymous KV reads, logout

**Files:**
- Modify: `packages/backend/src/services/auth/session.ts:171, :180, :237, :245-247`,
  `packages/backend/src/services/auth/crypto.ts:65-105`, `packages/backend/src/routes/auth.ts:625-639`
- Tests: `packages/backend/src/services/auth/session.test.ts`,
  `packages/backend/src/routes/auth.test.ts`

**Problem (evidence).**
- A session's KV key is the cookie token verbatim (`session:<token>` — proved by listing the
  KV keys after a login through the real router): anyone who can list the namespace holds
  every live session.
- `resolveEncryptionKey` reads `bootstrap:session-key` from KV on **every** call, even when
  `SESSION_ENCRYPTION_KEY` is set (the config-change guard at crypto.ts:90), and it runs at
  the top of `authRoutes.handle` (:296) before any routing — so an anonymous loop on
  `/api/auth/session` spends one KV read per request against the Free plan's 100,000 a day.
- B5 — `POST /api/auth/logout` deletes without reading: a made-up cookie costs one KV delete
  per request (the Free plan allows 1,000 deletes a day).

**Required behavior.**
1. (D1) The KV key is `session:` + lowercase hex SHA-256 of the token (WebCrypto), through
   one `sessionKey(token)` helper used by create, get, the sliding rewrite and delete. No
   read of legacy keys.
2. `resolveEncryptionKey` resolves at most once per isolate per (namespace, secret): a
   module-level cache. The guard read and the self-provisioning happen once. Export a test
   seam that resets the cache. When running on a self-provisioned key, `console.warn` once
   per isolate (no secret in the message).
3. Logout deletes only when the session record exists (one read; zero deletes for an
   unknown cookie).
4. (D2) `README.md:116` stops claiming that namespace read access alone never exposes
   tokens: say it holds when `SESSION_ENCRYPTION_KEY` is set as a secret, and what happens
   when it is not.

**Tests.**
- `session.test.ts` — `createSession` stores under `session:<sha256 hex of the token>`; no
  KV key contains the token; `getSession(token)` returns the record; an unknown
  well-formed token → null; `deleteSession` of an unknown token → 0 deletes.
- `auth.test.ts` — B5 inverted: logout with a made-up cookie → 0 KV deletes.
- `auth.test.ts` — `GET /api/auth/session` without a cookie → **0** KV reads;
  `GET /api/auth/platform/status` → 0 reads; with `SESSION_ENCRYPTION_KEY` set, a second
  request on the same namespace triggers no further bootstrap read.
- Cache: same namespace + same secret → the same key without another read; a different
  secret on the same namespace → the other key (after the reset seam).

**Commit:** `fix(auth): hash session keys, cache the encryption key, cheap logout`

---

### Task 10: The session cookie is always `Secure`

**Files:** `packages/backend/src/core/http.ts:92-128`; tests
`packages/backend/src/routes/auth.test.ts` (and any test asserting `Set-Cookie`); docs:
`README.md` (local development), `docs/self-hosting.md`, `docs/tutorial-beginners.md`.

**Problem (evidence).** The cookie is named `__Host-cms_session`, and for a plain-http
deployment (local development, `http://localhost:5173`) `cookieAttributes` drops `Secure`
(http.ts:104) on the false belief that a browser would reject Secure over http. Browsers
reject a `__Host-` cookie **without** Secure. Verified in headless Chromium 159 against a
local server sending cookies built exactly like the Worker's:
`__Host-…` without Secure → **not sent back**; `__Host-…` with Secure → sent back (over
http, on `localhost` and on `127.0.0.1`); a plain `cms_session` without Secure → sent back.
The documented local setup therefore cannot keep a login.

**Required behavior.** `cookieAttributes` always appends `; Secure` (SameSite rules
unchanged); the `httpsDeployment` parameter may go. The name stays `__Host-cms_session`.
Rewrite the comment (it states the false claim). Docs: local development must use
`localhost` or `127.0.0.1`; browsers cannot keep a `__Host-` cookie on any other plain-http
host.

**Tests.** With `GITHUB_REDIRECT_URI = 'http://localhost:5173/auth/callback'`: every
`Set-Cookie` the Worker emits (client login, `/session` refresh, logout clearing) contains
`Secure`, `HttpOnly`, `Path=/`, `__Host-cms_session`, and no `Domain`.

**Commit:** `fix(auth): always mark the session cookie Secure`

---

### Task 11: Review workflow — validation, races, and a silent publish failure

**Files:**
- Modify: `packages/backend/src/routes/review.ts:107-212`,
  `packages/backend/src/routes/repositories.ts:139-193, :714-758`
- Modify: `packages/frontend/src/features/settings/SettingsPage.tsx:140-186`,
  `packages/frontend/src/services/editorState/index.ts:27-37` (code map),
  `packages/frontend/src/i18n/messages.ts`
- Tests: `packages/backend/src/routes/review.test.ts`,
  `packages/backend/src/routes/repositories.test.ts`,
  `packages/frontend/src/features/settings/SettingsPage.test.tsx`

**Problem.**
- Merge and close take **any** pull-request number; the queue lists every open PR whose
  head starts with `cms/` without checking its base. A PR whose base was changed merges
  into that branch; the deploy then builds the default branch and the answer says
  "published".
- A save that starts before an approve commits after the merge, is handed the already-merged
  PR as "pending", and the next save deletes the branch with that commit. The same happens
  between a reject's close and its branch delete.
- `review.ts:150-164`: when the publish after a merge throws, the error is swallowed and the
  answer is "success, no failures". In `SettingsPage.tsx:171-178` the warning is set and
  then erased by `load()`, which starts with `setError(null)` (:75).
- Double-clicking Approve or Reset password sends the request twice.

**Required behavior.**
1. Both routes fetch the PR first and answer `409 invalid_review_target` unless: it is
   open, its head is a `cms/*` branch, and (merge only) its base is the repository's default
   branch.
2. After a successful merge the head branch is deleted (a 404 is tolerated) — as reject
   already does — so a late commit cannot land on a merged branch.
3. A thrown publish after the merge becomes
   `failures: [{ platform: 'deploy', error: <mapped message, no secrets> }]`; the response
   keeps `success: true`.
4. Review-mode save: after the commit lands on the branch, read the open PR again. If it is
   no longer open, answer `409 review_closed` and leave the editor dirty (the next save
   starts a fresh review, as `prepareReviewBranch` already does). Never return the URL of a
   merged or closed PR as pending.
5. Frontend: `handleApprove` reloads first and sets the banner **after** the reload;
   Approve/Reject and Reset password have an in-flight guard (buttons disabled while the
   request runs); `review_closed` is mapped in `MAPPED_SAVE_CODES` with EN/FR copy ("This
   change was already reviewed while you were saving. Save again to submit it anew.").

**Tests.**
- `review.test.ts` — a PR whose base is not the default branch → 409 and no merge call; a
  closed PR → 409; a non-`cms/` head → 409; after a successful merge `deleteBranch` was
  called with the head branch; a throwing publish → `success: true` and one failure entry.
- `repositories.test.ts` — the race: `findOpenPullRequest` answers the PR on the first call
  and null on the second → 409 `review_closed`; the response never carries the old PR URL.
- `SettingsPage.test.tsx` — approve whose publish fails → the warning is visible **after**
  the reload; a second click while in flight sends no second request; the same for Reset
  password.

**Commit:** `fix(review): validate pull requests, close the save/merge race, report publish failures`

---

### Task 12: Publishing reports what actually happened

**Files:**
- Create: `packages/backend/src/services/deploy/run.ts` (+ `run.test.ts`)
- Modify: `packages/backend/src/routes/deploy.ts:284-385`,
  `packages/backend/src/services/deploy/publish.ts:79-132`,
  `packages/backend/src/routes/review.ts` (record the run after the approval publish),
  `packages/backend/src/services/deploy/cloudflare.ts`, `vercel.ts` (a `getDeployment` by id),
  `packages/shared/src/deploy.ts` (a `PublishRun` type)
- Modify (frontend): `packages/frontend/src/services/publish/index.ts`,
  `packages/frontend/src/features/publish/PublishPanel.tsx`, `packages/frontend/src/features/editor/EditorView.tsx:109-134`,
  `packages/frontend/src/api/deploy.ts`, `packages/frontend/src/i18n/messages.ts`
- Tests: `packages/backend/src/routes/deploy.test.ts`, `deployPipeline.test.ts`,
  `packages/backend/src/services/deploy/cloudflare.test.ts`, `vercel.test.ts`;
  `packages/frontend/src/services/publish/index.test.tsx`,
  `packages/frontend/src/features/editor/EditorView.test.tsx`

**Problem.**
- After triggering a deploy the panel polls "the latest deployment of each project" and
  never compares it with the build it just started. While the new build is queued, the
  first poll sees the previous success and shows the old address as live; if the new build
  then fails, nobody is told. The editor does the same: it prints "Live at …" as soon as the
  deploy is accepted (EditorView.tsx:122-128).
- When one platform publishes and another fails, the failure is dropped
  (publish/index.ts:109-117; PublishPanel.tsx:123-125 renders only `state.error`).
- Every poll rebuilds the full link list — every project on Cloudflare and Vercel — every
  five seconds for up to five minutes, and a rejected platform token is retried until the
  timeout. `PublishPanel` resets after four seconds without reloading, so the chips fall
  back to the state from before the publish, and only the first chip follows the cycle.
- Link matching is case-sensitive (`publish.ts:60`, `deploy.ts:296`) although the same route
  lower-cases for the repo lock.

**Required behavior.**
1. **Run record.** After `triggerProductionDeploy` (manual publish and approval publish),
   store `publish-run:<connectionOwner>:<owner>:<repo>` =
   `{ startedAt, deployments: [{ platform, projectName, deploymentId }], failures }` with a
   15-minute TTL. One write per publish.
2. **`GET /api/deploy/links/:owner/:repo/run`** answers the run with live states —
   `{ startedAt, deployments: [{ platform, projectName, deploymentId, state, url }],
   failures }`, or `null` when there is no run. For each recorded deployment it fetches
   **that** deployment by id (Cloudflare:
   `GET /accounts/{account_id}/pages/projects/{project_name}/deployments/{deployment_id}`;
   Vercel: `GET /v13/deployments/{id}`), mapped by the existing mappers. No project listing is
   called. A transient fetch failure yields `state: 'unknown'` for that deployment. A 401 or
   403 from the platform marks the connection's token invalid (once) and answers with the
   existing `platform_token_invalid` mapping, so the caller stops. Only deployments the
   Worker itself recorded are ever queried — no client-supplied ids. Access rule identical to
   the status route (an admin, or the client locked to that repository).
3. **Frontend `usePublish`** polls `/run` (5 s cadence, 5 min timeout). The cycle settles
   only when every started deployment reports a settled state: all `success` → `done`;
   any `error`/`canceled` → `failed`. Trigger-time `failures` are kept in the state and
   rendered even when the other platforms succeeded. A `null` run keeps polling. An HTTP
   401 `platform_token_invalid` ends the cycle at once.
4. **`PublishPanel`**: each platform chip shows its own deployment's state during the cycle;
   every platform that did not publish is named; when the cycle settles the result is held,
   the links are reloaded, and only then does the panel return to idle.
5. **`EditorView.autoPublish`**: after the trigger the note says "Publishing…"; it becomes
   "Live at <url>" only when the run settles successful; on failure or timeout it says the
   publishing did not finish and points to the pages list.
6. The old status poll (`GET …/status`, frontend `getDeployStatus`) has no caller any more:
   remove both with their tests, or keep them with a stated reason in the ledger.
7. Link matching compares lower-cased on both sides.

**Tests.**
- `run.test.ts` — a stored run is read back inside its TTL shape; absent → null.
- `deploy.test.ts` / `deployPipeline.test.ts` — after a publish exactly one run record is
  written with the returned deployment ids; `/run` returns by-id states and the fetch stub
  shows the by-id URL and **no** project listing; a 401 → `platform_token_invalid` and the
  token marked invalid once; a client session cannot read another repository's run.
- `cloudflare.test.ts`, `vercel.test.ts` — `getDeployment` hits the by-id endpoint and maps
  `readyState` / `latest_stage.status` exactly as the listing mappers do.
- `publish/index.test.tsx` — (a) a run whose deployment is still `queued`/`building` keeps
  the cycle busy and never reaches `done`, whatever older deployments report; (b) all
  `success` → `done` with the new deployment's url; (c) one `error` → `failed`; (d) trigger
  failures alongside successes → still `done`, and the failures are in the state; (e) 401
  → the cycle ends and no further poll is made; (f) no run for 5 minutes → `timeout`.
- `EditorView.test.tsx` — after a save the note never reads "Live at" before the run
  succeeds; on a failed run it does not read "Live at".
- Link matching: a project stored as `Octocat/Site` is found for `octocat/site` in both
  places.

**Ledger note (not verifiable here):** the two by-id endpoint shapes come from platform
docs; they were not exercised against the live APIs.

**Commit:** `fix(publish): track the deployments that were actually started`

---

### Task 13: A status write must not revert a refreshed platform token

**Files:**
- Modify: `packages/backend/src/services/deploy/connections.ts:104-126`
- Tests: `packages/backend/src/services/deploy/connections.test.ts`,
  `packages/backend/src/services/deploy/refresh.test.ts` (create),
  `packages/backend/src/routes/deployPipeline.test.ts`

**Problem.** `touch()` reads the whole connection record — tokens included — and writes it
back (:119-125). It runs after every publish (`lastUsedAt`, publish.ts:116-119) and on every
401/403 during a status read (`tokenInvalid: true`, deploy.ts:308). A token refresh does the
same with the new pair (refresh.ts:64-73). When a status read and a publish overlap while
the token is expiring, the status read stores the new pair and the publish then writes back
the pair it read earlier: the next call fails until someone reconnects the platform by hand.
The refresh wiring itself (`refresh.ts`) has no test at all.

**Required behavior.**
1. Status fields (`lastUsedAt`, `tokenInvalid`) move to their own KV key
   `deploy-status:<owner>:<platform>`. The credential record keeps its key
   (`deploy:<owner>:<platform>`) and holds tokens and static fields only. `get()` reads both
   and merges them; when the status key is absent, legacy values inside the credential
   record are used, so existing data keeps working.
2. `put()` (connect, refresh) never writes status fields. `touch()` writes only the status
   key and never reads or writes a token.
3. `refresh.ts` behavior is unchanged; it gets tests.
4. With Task 12 in place, a rejected token is marked once and the poll stops.

**Tests.**
- `connections.test.ts` — the race: request A reads (token T1) → request B refreshes and
  stores T2 → A calls `touch({ lastUsedAt })` → `get()` returns T2 (today: T1). A legacy
  record carrying `lastUsedAt` / `tokenInvalid` inline still reads correctly. `put()` leaves
  an existing status key untouched.
- `refresh.test.ts` — a connection whose `tokenExpiresAt` has passed refreshes before the
  call; a 401 mid-call refreshes and retries exactly once; a failed refresh rethrows the
  original 401; a rotated refresh token is persisted; a pasted-token connection never
  refreshes. Fixtures come from helper functions (see Global Constraints).
- `deployPipeline.test.ts` — a 401 during publish marks the token invalid once.

**Commit:** `fix(deploy): keep connection status out of the credential record`

---

### Task 14: The single-file bundle ships the grant keep-alive cron

**Files:**
- Create: `packages/backend/src/scheduled.ts` (+ `scheduled.test.ts`)
- Modify: `packages/backend/src/index.ts:13-28`, `packages/backend/src/index-single.ts:18-36`,
  `scripts/wrangler.template.toml`, `scripts/smoke-single.mjs:179-182`,
  `scripts/setup.mjs:50` (export the wrangler pin), `scripts/dryrun-single.mjs` (if it
  asserts template contents)
- Docs: `docs/self-hosting.md`, `README.md`

**Problem.** `index-single.ts` exports no `scheduled` handler and
`scripts/wrangler.template.toml` has no `[triggers]`; the main build has both
(`index.ts:22-28`, `packages/backend/wrangler.toml:39-40`). An instance installed from the
single-file bundle therefore never rotates its GitHub grants: a login with no traffic for
about six months loses its token — the admin and every client access of that login — although
`docs/github-app.md:108-117` promises a dormant login never lapses. The smoke script also
spawns an unpinned `wrangler` while the installer pins `4.124.0`.

**Required behavior.**
1. One `scheduled` handler, shared by both entry points (today's `index.ts` body).
2. The template gains `[triggers]` with `crons = ["17 4 * * *"]` and a comment; `build:single`
   carries it into `dist-single/wrangler.toml`.
3. `smoke-single.mjs` asserts that the built toml contains the cron, starts the dev server
   with `--test-scheduled`, and requests the scheduled route once. **Expected:** HTTP 200 and
   the `Grant keep-alive:` log line (local KV, nothing to rotate). It spawns the pinned
   wrangler version, sharing the installer's constant.
4. Docs: the self-hosting guide and the README note that the daily cron is part of the
   template and needs no extra step.

**Tests.** `scheduled.test.ts` — both entry points export a `scheduled` function; calling it
with a mock KV and no grants logs a summary and writes nothing (mock `virtual:embedded-assets`
for the single-file entry).

**Commit:** `fix(single): ship the grant keep-alive cron in the single-file bundle`

- [ ] **Gate G2:** run § Verification. Generate the review package and dispatch the
  fresh-context reviewer as the executing-plans skill prescribes, with § Review Focus
  verbatim. Sort the findings: one fix pass for Critical/Important, each fix verified by a
  test that failed first; Minor findings go to the ledger as deferred. Then **STOP** and
  send § Report. Do not start Stage 3.

---

## Stage 3 — should-fix remainder (on "continue" only)

### Task 21: Oversize photos are shrunk in the browser at save time (D9)

**Added 2026-12-15 from the human partner's brief; it runs before Task 15.**

**Files:**
- Create: `packages/frontend/src/services/images/shrink.ts` (+ `shrink.test.ts`)
- Modify: `packages/frontend/src/services/images/index.ts` (`ApiImageManager.uploadImage` —
  the app's only upload path; the hook lives here, before `apiUploadImage`),
  `packages/frontend/src/features/editor/ElementEditor.tsx` (pick-time gate),
  `packages/frontend/src/services/editorState/index.ts` (save phase 1 note),
  `packages/frontend/src/features/editor/EditorView.tsx` (`describeSaveError`,
  note rendering), `packages/frontend/src/i18n/messages.ts`
- Docs: `README.md` (FAQ), `docs/self-hosting.md`

**Required behavior.**
1. Only a file over `MAX_IMAGE_BYTES` is shrunk; at or under the cap the same File
   instance passes through untouched — no re-encode, no quality loss.
2. Decode with `createImageBitmap(file)` (EXIF orientation applied, EXIF/GPS dropped).
   Missing `createImageBitmap` or a failed decode → fail with `image_unreadable`.
3. Ladder: long edge 2000 → 1000 → 640 px, never below 640; draw onto a canvas with
   `imageSmoothingQuality = 'high'`, fill white first for JPEG output; encode at
   quality 0.8; take the first rung whose output is ≤ `MAX_IMAGE_BYTES`. Nothing fits
   at the floor → the existing too-large error (`file_too_large`).
4. Format rule: input `image/jpeg` → request `image/jpeg`; anything else → request
   `image/webp`; if the returned blob's type is not `image/webp`, accept what the
   browser returned (Safari silently falls back to PNG). Extension from the returned
   blob (`.jpg`/`.webp`/`.png`), `new File([blob], <basename>.<ext>, { type: blob.type })`.
5. Pick-time gate: stop refusing oversize files EXCEPT GIFs over the cap (a re-encode
   would silently drop the animation). The extension allowlist check stays exactly as
   it is (the SVG ban depends on it).
6. Tell the person: in save phase 1, a committed asset smaller than its queued file
   records a note on the controller (`imageShrunkNote`); `EditorView` renders
   `editor.imageShrunk` ("Photo shrunk from {from} to {to}." / "Photo réduite de
   {from} à {to}.") with one-decimal sizes in the app locale. `image_unreadable` is
   localized in `describeSaveError` (EN/FR, `review_closed` precedent).

**Still refused:** GIFs over the cap (pick time); files the browser cannot decode
(for example a HEIC named `.jpg`); an image that still does not fit at the 640 px floor.

**Named limits (ledger):** an animated WebP/AVIF over the cap is flattened to a still;
EXIF is stripped; the repository stores the web-sized image, not the original.

**Tests (write first, watch them fail).**
- `shrink.test.ts` — over-cap file shrunk under the cap with the extension from the
  returned blob; at/under-cap file passed through as the same instance; Safari-style
  PNG fallback yields a `.png` name; undecodable file → `image_unreadable`;
  ladder stops at 640 px with `file_too_large`.
- `ElementEditor.test.tsx` — an oversize JPEG is queued (`onImageFile` called); an
  oversize GIF is refused with `imageTooLarge` (changed D7 assertion — ledgered).
- `editorState.test.ts` — the shrink note with a fake manager returning a smaller size.
- The backend is untouched: no backend test changes, no `packages/shared` change.

**Commit:** `feat(images): shrink oversize photos in the browser at save time`

---

### Task 15: The whole-file rewrite fallback (case T6)

**Files:** `packages/frontend/src/services/htmlParser/parser.ts:426-507` (the fallback
decision), `:788-792` (`fallbackSerialize`); tests
`packages/frontend/src/services/htmlParser/parser.test.ts`.

**Problem.** When the element's serialized markup is not found verbatim in the source — the
author wrote single quotes, ` />`, entities, or mixed formatting across identical elements —
the parser re-serializes the whole document. Reproduced: changing one image's `src` on a page
with comments outside `<html>` committed a file that had lost both comments, turned
`&copy;` into `©`, `<meta charset='utf-8'>` into double quotes and `data-editable` into
`data-editable=""`.

**Required behavior.**
1. Before falling back, locate the element in the source with a tolerant matcher: same tag,
   same attribute set after lower-casing names and decoding values; the k-th matching start
   tag is the k-th matching element in document order. Patch only that element's source span.
2. Verify the surgical result: re-parse the patched source and check that every other
   element serializes exactly as before and that the target equals the intended replacement.
   If the check fails, use the whole-document fallback (rule 3).
3. The whole-document fallback is lossless outside `<html>`: the source's doctype and
   everything before `<html` and after `</html>` are kept; only the document element's
   serialization is spliced in between.

**Tests.** T6 inverted: the committed file equals the source with only the `<img>` tag
changed — both comments, `&copy;`, the single-quoted attributes and ` />` preserved. Also:
two elements written with different quoting are each patched in the right place; a page the
matcher cannot decide on still commits through the whole-document fallback and keeps the
comments.

**Commit:** `fix(editor): never rewrite the whole page to edit one element`

---

### Task 16: UI truthfulness and request races (frontend)

Each item gets a render test in the owning component's test file (create it if there is
none) that shows the wrong behavior first.

a. **Sign-in buttons that do nothing.** `AuthContext.tsx:44, :126-129` — `login` is async
   but typed `() => void`, and seven components pass it raw to `onClick` (`Header.tsx:82`,
   `Sidebar.tsx:147`, `RepositoriesPage.tsx:110`, `PagesPage.tsx:140`, `SettingsPage.tsx:240`,
   `OAuthCallbackPage.tsx:152`, `EditorView.tsx:480`). With the backend unreachable the click
   does nothing and the rejection is unhandled. Fix: type it `() => Promise<void>`; every
   site goes through a handler that catches and shows `m.login.serverUnreachable`
   (`ClientLoginPage.tsx:153-164` already does this).
b. **Rate limit shown as a wrong password.** `ClientLoginPage.tsx:141-144`: a 429 falls into
   `m.login.invalid`. Fix: a distinct message (`m.login.rateLimited`, EN/FR).
c. **Cloudflare connect form** (`HostingPlatformsCard`): a blank account id cannot submit
   (disabled button or a validation message).
d. **Stale and out-of-order lists.** `PagesPage.tsx:76-106`: click folder A then B, A answers
   last → the heading says B and the list is A's; a failed folder load leaves the previous
   folder's files on screen; the previous repository's data survives a route change. Fix: a
   request counter per loader (answers that are not the latest are ignored), the list cleared
   while loading, and one effect keyed on `[owner, repo]` that resets `htmlFiles`,
   `contents`, `currentPath`, `searchQuery` and the error.
e. **Stale error banner.** `RepositoriesPage.tsx:40-73`: a successful refresh leaves the old
   banner. Fix: clear it at the top of `load()`.
f. **"Your pages are loading" forever.** `ClientPagesPage.tsx:80`: render it only while
   loading.
g. **Small copy and locale faults.** `SettingsPage.tsx:460`: dates follow the browser locale —
   format per app locale (`fr-FR` / `en-GB`), as `RepoTile.tsx:300-307` does.
   `RepositoriesPage.tsx:133`: "1 repositories" → singular. `NotFoundPage.tsx:15-17`: the
   button labeled "Repositories" links to `/`; navigate by role or use a neutral label.
h. **Hard-coded English in the error boundary.** `ErrorBoundary.tsx:35-43`: add a translated
   boundary inside `I18nProvider` around the router, keeping the outer one for
   provider-level crashes.

**Commit:** `fix(ui): surface failures and ignore stale responses`

---

### Task 17: Accessibility — alternative text and keyboard focus

a. **Alt text for photos.** An image row offers a src field, a file picker and the list of
   existing images — nothing else, and a new image is inserted with `alt=""`. Every photo
   added here is invisible to screen readers. Fix: `EditableElement` gains `alt: string | null`;
   a new operation `edit-alt` sets the attribute on an `<img>` (an empty value keeps `alt=""`;
   the attribute is never removed) and errors on other tags; the image row gets a labeled
   input; EN/FR strings. Tests: `parser.test.ts` (set, clear, wrong tag, surgical patch) and
   `ElementEditor.test.tsx`.
b. **Dialogs never receive focus.** `Modal.tsx:38-56`, `ConfirmDialog.tsx:47-66`: Escape and
   the buttons work, but focus is not moved into the dialog and Tab cycles the page behind
   it. Fix: focus the dialog on open, wrap Tab / Shift+Tab at its bounds, return focus to the
   trigger on close, `aria-modal="true"`, and a label relationship to the title. Tests in the
   owning component test files.

**Commit:** `feat(a11y): alt text for photos and contained focus in dialogs`

---

### Task 18: Smaller backend correctness

a. **Empty repository (case B3).** Listing the pages of an empty repository answers 409
   `merge_conflict` — "The file was modified on the remote." — because GitHub's 409 "Git
   Repository is empty" is shaped as `MergeConflictError` (`client.ts:183-185`). Fix: a
   distinct `repository_empty` (409) with guidance ("add an index.html on GitHub first") and
   EN/FR copy.
b. **Non-JSON 200 from a platform.** `services/deploy/http.ts:78-82`: `platformRequest`
   throws a raw `SyntaxError`; the same failure class was fixed for file reads only. Fix:
   `PlatformError(502, null, 'non-JSON platform response')`.

Tests in `packages/backend/src/routes/repositories.test.ts` and the deploy http tests.

**Commit:** `fix(api): clear errors for empty repositories and non-JSON platform responses`

---

### Task 19: Docs, installer and tooling

a. **The installer overwrites an existing Worker.** `scripts/setup.mjs:218-222, :239-247,
   :292`: it accepts a name that already exists on the account. The template comment
   (:15-17) and `docs/self-hosting.md:51-53` warn that a collision overwrites that Worker,
   but nothing checks, and the probe deploy replaces the existing Worker's code before any
   credential is entered. Fix: after the Cloudflare login, check whether the name is taken
   (`wrangler deployments list --name <name>` — a non-zero exit means it is free) and fail
   before creating a KV namespace or deploying, asking again for a different name.
   `dryrun-single.mjs` covers it with the mock `npx`.
b. **(D2) The installer sets an encryption key.** `setup.mjs` generates
   `SESSION_ENCRYPTION_KEY` (32 random bytes, base64) and sets it with the same stdin piping
   as the GitHub secret; the dry run asserts it never lands on disk or in an argument list.
c. **Encryption-key wording.** `README.md:116`, `docs/deployment.md:65-69`,
   `docs/tutorial-beginners.md:180` (calls the key "required"; the code self-provisions one) —
   one consistent statement everywhere: the key is set by the installer or by hand; without
   it the Worker generates one and stores it in the same namespace, which gives no protection
   against someone who can read that namespace.
d. **Local OAuth overrides belong in `.dev.vars`, never in `wrangler.toml`.**
   `docs/tutorial-beginners.md:182-193` and `docs/github-app.md:61` say otherwise; a beginner
   who follows them and later deploys ships a Worker that redirects OAuth to localhost.
e. **`docs/github-app.md:113-116`** — "even a completely dormant login never lapses" is
   false: the cron keeps the grant fresh, but an unused session still ends after 400 days
   (`session.ts:35`). Reword.
f. **Smaller drift.** `.github/workflows/ci.yml:34-37` (the size comment: ~687 KiB is stale —
   the bundle is 748,523 bytes ≈ 731 KiB — and the free-plan rationale is gone; say
   "voluntary regression budget"); `packages/backend/scripts/seed-local.mjs:41` (seeds a
   7-day session; make it 400 days); the route lists in `README.md:209` and
   `docs/architecture.md:110` (add `review` and `vercelDirect`); `docs/self-hosting.md:215-216`
   (ten admin sign-in starts and twenty client logins per hour per IP); a one-line status
   banner at the top of `docs/multi-tenant-auth-study.md` and `docs/code-review-fix-plan.md`
   naming the statements that no longer hold.
g. **Upgrade notes**, written for an operator (README "Updating your instance" or the
   self-hosting guide): after this release everyone signs in again once, and old session keys
   should be purged (give the commands); photos over 1 MiB are shrunk in the browser at save
   time (the 1 MiB cap stays for the Free plan, D9; GIFs over the cap are refused); photo
   paths are now relative to the page (existing root-relative photos on sub-folder pages are
   not migrated); local development needs `localhost` or `127.0.0.1`; the single-file bundle
   now registers a daily cron.

**Commit:** `docs: correct the self-hosting guide and harden the installer`

- [ ] **Gate G3:** run § Verification. Continue to Stage 4.

---

## Stage 4 — dead code and hygiene

### Task 20: Dead code

Remove each item after confirming zero usage with grep; anything that turns out to be used
stays, with a ledger line.

- `packages/frontend/src/i18n/messages.ts:64, :66, :354-363, :713-722` —
  `login.clientPoints` / `login.developerPoints`, defined in both dictionaries, rendered
  nowhere.
- `packages/frontend/src/api/repositories.ts:28-31` — `getRepository`, exported and never
  called.
- `packages/frontend/src/ui/components/icons.tsx:155-189` — `ExternalIcon`, `GitHubIcon`,
  `VercelIcon`, `CloudflareIcon`.
- `packages/backend/src/services/deploy/vercel.ts:41` — `targets` on `VercelProject`, never
  read; `:320` — the `x-vercel-size` header (not part of the Vercel API; `Content-Length` is
  set from the body) and its assertion in `vercel.test.ts:218`.
- `packages/backend/src/routes/repositories.ts:930-931` — stray blank lines.

**Commit:** `chore: remove dead code`

- [ ] **Gate G4:** run § Verification; fresh-context review of everything committed since
  G2; send § Report.

---

## Verification

Run at every gate, from the repository root:

- [ ] `git status --short` — **Expected:** clean (the ledger is tracked as
  `.plan-workspace/2026-12-14-audit-fixes.md/progress.md` since 2026-12-18).
- [ ] `npm run typecheck` — **Expected:** 0 errors.
- [ ] `npm test` — **Expected:** backend and frontend all green; report the exact counts (at
  least the baseline plus the tests this plan adds).
- [ ] `npm run build:single && npm run smoke:single && npm run dryrun:single` —
  **Expected:** all pass; `dist-single/nomad-cms.worker.js` ≤ 819,200 bytes (report the size).
- [ ] `git diff main...HEAD | grep -nE "gho_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,}|github_pat_|BEGIN [A-Z ]*PRIVATE KEY"`
  — **Expected:** no output.
- [ ] The ledger has a `complete` line for every task done and a `Ruling:` line for every
  deviation.

## Operator notes (for the human partner at deploy time — not the executor's job)

- Everyone signs in again once after this release (D1). Old and new session keys look alike
  by name (both are `session:` followed by 64 hex characters), so the purge below removes
  **every** session: run it right after the new Worker is live and before anyone signs in
  again — done later, it signs people out once more.
  `npx wrangler kv key list --namespace-id <sessions namespace id> --prefix "session:"`, then
  `npx wrangler kv bulk-delete <file with those keys> --namespace-id <sessions namespace id>`
  (from `packages/backend`).
- Photos are limited to 1 MiB on the Workers Free plan (D7). For a Paid-plan instance, raise
  `MAX_IMAGE_BYTES` and rebuild.
- Deploys, merges and pushes stay with the human partner.

## Report

The message at G2 — and again at G4 — contains: the commit range; exact test counts and the
bundle size; per-task status (done, or blocked with the reason); "Rulings I made" (exhaustive,
each with its cost if wrong); "Deferred minors"; the path sweep table from Task 7; and
everything the plan asked for that could not be verified offline (for example the two
platform by-id endpoints).

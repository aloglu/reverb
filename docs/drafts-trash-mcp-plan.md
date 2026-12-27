# Implementation plan for Drafts, Trash and the MCP server

**Historical plan.** The original design and checks below predate the change to a standalone Drafts inbox, manual entry within stacks, Trash in Settings and one permission policy per account. The current [operating guide](mcp.md) supersedes this plan.

The starting point was `3b4db63`, SQLite schema 12. Migrations 13–15 cover draft batches, library recovery and MCP. Trash stores snapshots and references to retained images. MCP uses one table indexed by record kind, owner, connection and expiry. It includes the approval and session data originally proposed for later migrations. Backups exclude live access and pending requests.

## Local verification

- **Storage and recovery.** The upgrade rehearsal used a disposable schema 12 database with two users. It preserved schedules, reviews, shared images, notes and interrupted drafts. Both old and new backups restored. The rollback check used the original database code with the matching old volume. The low-space check rejected the operation.
- **Drafts and Trash.** Chromium tests covered reload, restore, failed autosave, retry, a conflicting edit and saving both versions. During reconnect, the editor and Add Card button stayed in place. Submitting drafts from an assistant while the owner typed left the manual draft intact. Revoking the assistant left both batches available.
- **Design and motion.** Phone and desktop checks covered focus, reduced motion, narrow layouts and text contrast in all five themes in light and dark modes. The full browser run passed 201 tests and skipped 25. One phone tap test timed out. Follow-up checks found small close controls. The fix enlarged the tap areas and batched the measurements. The 44 px check passed on rerun.
- **Connections.** The build, 182 unit and integration tests and Docker smoke check passed. The [operating guide](mcp.md#troubleshooting) lists the two client versions exercised through a local HTTPS proxy. Tests used local accounts and automated form responses.
- **Still unverified.** Real assistant accounts, a public tunnel, installed phone apps and physical keyboards or touchscreens need separate checks. The browser runs used Chromium with phone and desktop profiles.

## Delivery order

Ship Drafts and Trash as features for every user. Then add an optional Model Context Protocol (MCP) server so connected assistants can work with reverb. Keep one Docker container, one HTTP port, one data volume and passkey sign-in. Manual use, Drafts, Trash and MCP must work with AI Assist disabled and no AI key.

| Step | Deliverable | Depends on | Ready when |
| --- | --- | --- | --- |
| 0 | [Existing behaviour covered by tests, shared service boundaries](#0-protect-existing-behaviour) | Current app | Existing web flows still pass |
| 1 | [Draft batches and upgrade of existing AI work](#1-give-each-batch-its-own-workspace) | 0 | An upgrade preserves work and separates batches |
| 2 | [Trash, restore and permanent removal](#2-make-deletion-recoverable) | 1 | Restoring content preserves scheduling and images |
| 3 | [Drafts inbox, manual autosave and AI Assist](#3-deliver-the-drafts-inbox-and-manual-entry) | 1, 2 | Users can resume across devices and discard batches safely |
| 4 | [MCP transport, authorization and Connections](#4-connect-an-assistant-securely) | 0–3 | A user can connect, restrict and revoke an assistant |
| 5 | [Permissions, approvals, activity and undo](#5-enforce-permissions-and-approvals) | 4 | No action can exceed its grant or run twice on retry |
| 6 | [Library, statistics, drafts and editing tools](#6-expose-the-library-through-mcp) | 5 | Web and assistant operations follow the same rules |
| 7 | [Study, study options, media and file transfer](#7-complete-the-learning-workflows) | 6 | All learning workflows pass end to end |
| 8 | [Compatibility, upgrade rehearsal and release](#8-verify-and-release) | 7 | The release checks below pass |

Start with the upgrade fixture and the visual reference in step 0. Apply the [design and motion checks](#design-and-motion-checks-for-every-step) to each change that affects a screen, including updates from the server. A step stays open until its checks pass.

Steps 1–3 form the first release candidate. Keep MCP disabled by default throughout. Steps 4–8 form the full server release. A separate, optional MCP Apps project could later render cards and charts inside compatible assistants. No MCP client, external tool connections or extra AI provider is in scope.

The user-facing choices below follow the design discussion. Table names, routes, migration numbers, conflict handling and test fixtures are proposed implementation details. Confirm available migration numbers against the branch before coding.

## Design and motion checks for every step

The existing app is the design reference. Keep each change small enough to compare the complete interaction before and after it. Include the screen the user came from and the return trip.

- [ ] **Before coding**, identify the closest existing interaction. Note what should stay in place, what leaves first, what enters next and where focus returns. List any intentional differences. Check the smallest phone layout before committing to a new control.
- [ ] **Reuse the existing design.** Use [theme values and styles](../apps/web/src/styles/theme.css) for type, spacing, surfaces, focus, contrast and crisp key edges. Match the pressed state, sound preferences and visual weight of nearby controls. Keep one clear primary action. Avoid extra badges, floating panels, decorative motion and permanent navigation items.
- [ ] **Reuse the motion.** Follow [page transitions](../apps/web/src/lib/screenMotion.ts), [Swap](../apps/web/src/components/Swap.tsx), [Reveal](../apps/web/src/components/Field.tsx), [presence](../apps/web/src/lib/presence.ts) and [shared motion curves](../apps/web/src/lib/motion.ts). Keep outgoing content until its exit finishes. Use actual animation completion for sequencing. Avoid new timing constants or changes to shared styles to fix one screen.
- [ ] **Check the full interaction.** Review phone and desktop at normal speed. Open, cancel, complete, undo where supported and go Back. Try an immediate reversal, repeated taps, slow data, failure and retry. Check for flashes, blank frames, jumps, overlapping labels, clipped edges, lost focus, lost scroll position or an animation that plays twice. Background updates must never steal focus or move a control under a finger.
- [ ] **Extend the existing tests in the same step.** Use the [frame recorder](../apps/web/e2e/motion.ts) to sample the moving element and a neighbour that should stay still or move with it. Assert order and continuity. Keep existing checks unless the agreed behaviour changes. Replace any obsolete assertion with one for the new behaviour. Keep the existing motion thresholds.
- [ ] **Check layout and access.** Include a 320 px viewport, long names, large counts and an open keyboard. Check [44 px phone tap areas](../apps/web/e2e/tap-areas.spec.ts), [forms and focus](../apps/web/e2e/forms.spec.ts) and [contrast](../apps/web/e2e/contrast.spec.ts) across all five themes in light and dark. Verify System mode follows the device. With reduced motion, reach the same final state immediately, including focus and scroll.
- [ ] **Record the result.** Note the flows and devices checked, intentional visual differences, tests run and any gaps. Compare matching before-and-after views and review motion at normal speed. Fix regressions before moving on. If shared navigation, styles or motion change, repeat the checks on other screens that use them.

## 0. Protect existing behaviour

- [ ] Run the checks at the end of this plan on the unchanged branch. Record existing failures. Use temporary databases and synthetic users for all testing.
- [ ] **Visual reference.** With the same sample content and viewport, capture representative views and motion before editing the UI. Include Today → stack → Back, Manual → AI Assist → Manual, Add Card, inline editing, deletion, Study → Today and a Settings sheet. Record the card flight, rolling count, stack fan, flip and rating keys. Keep these references for comparison through both releases.
- [ ] Create an upgrade fixture with two users, Basic and Cloze cards, shared images, suspended and overdue cards, a shared study preset, reviews, a cleared history with today's limits already used, and unfinished AI work. Also cover notes alone, orphan drafts and a run interrupted by restart.
- [ ] Add tests around the current web routes before moving logic. Extract one operation at a time from [server routes](../apps/server/src/routes/) into [services](../apps/server/src/services/). Start with creating cards, saving drafts, moving cards and deleting stacks. Extract study, stats and transfer operations when their steps begin.
- [ ] Keep HTTP parsing, cookies and response formatting in routes. Pass the authenticated user and permitted operations to services. Derive ownership on the server. Use the same validation, duplicate checks, study rules and transactions from the web app and MCP. Put reusable input and result schemas in [shared](../packages/shared/src/).
- [ ] Add revision counters to cards and stacks alongside the draft migration. Increment them on relevant web and MCP changes. Reuse them for conflict checks and safe undo.
- [ ] Use the [transaction guard](../apps/server/src/db/client.ts) for related writes. Keep model calls, user prompts and file transfers outside database transactions. Recheck permissions and record versions inside the final write.

**Migration rule for every step.** Update [Drizzle tables](../apps/server/src/db/schema.ts), fresh database setup, numbered migrations and [schema comparison tests](../apps/server/src/db/schema-drift.test.ts) together. Startup runs `INIT_SQL` before migrations. Defer indexes on new columns until the columns exist on old installations. Test a new database, upgrade from version 12, the oldest supported fixture and a second startup. Check foreign keys, data values and indexes. Reject a newer, unsupported schema before writing to it.

## 1. Give each batch its own workspace

**Current risk.** [DraftBoards](../apps/server/src/services/draftBoard.ts) uses one board per user. Saving the final included card can clear excluded rows. [CreateScreen](../apps/web/src/screens/CreateScreen.tsx) keeps unfinished manual input in memory. A new source of drafts must never replace a user's work.

### Storage and migration 13

- [ ] Add `draft_batches` with ID, owner, source (Manual, AI Assist or MCP), source connection ID and display label when relevant, title, stack ID or proposed name, notes, style, run status, timestamps and revision. One batch has one destination. Let a user choose it later. Delay creating a proposed stack until cards are added.
- [ ] Add `draft_items` with stable ID, batch, position, contents, hint visibility, both image references, inclusion state, duplicate information, undo data and revision. Distinguish an unfinished manual card from cards set aside for later. Index owner and recent activity, destination, and item order within a batch. Prevent cross-owner links.
- [ ] Copy each non-empty board and its drafts into one AI Assist batch. Preserve original IDs, notes, edits, positions, excluded rows, images, pending stack names and undo data. Include drafts whose board is missing. Mark interrupted runs stopped and retain partial results. Never restart a paid call automatically.
- [ ] Compare old and new counts and references inside the migration. Roll back on mismatch. Remove obsolete storage only after validation. Ensure startup cannot recreate a second source of draft data. A stale browser must refresh before it can modify a batch through an old, ambiguous endpoint. Protect the old card creation route that accepts draft IDs too.
- [ ] Preserve the current 300-item batch limit. Add an administrator setting for the maximum number of open batches per user. Choose the initial limit from tests with realistic text and images. Count concurrent submissions atomically. At the limit, allow users to finish existing work. Reject new submissions with an actionable message. Never silently expire or evict drafts.

### Service and browser API

| Proposed operation | Behaviour |
| --- | --- |
| `GET /api/drafts` and `GET /api/drafts/:id` | Page through summaries, then fetch one owned batch |
| `POST /api/drafts` and `PATCH /api/drafts/:id` | Create or rename a batch, set its destination and save notes |
| `POST /api/drafts/:id/items` and `PATCH /api/drafts/:id/items/:itemId` | Append, edit, set aside, exclude or reinstate a draft |
| `POST /api/drafts/:id/add` | Add selected items to the destination and resolve those items in one transaction |
| `DELETE /api/drafts/:id` | Stop any active run and move the batch to Trash |
| Batch-specific AI actions | Start, stop, draft more, change, redo and undo within that batch |

- [ ] Require the expected revision on edits. If two devices change the same item, preserve unsent input and offer reload or save as a separate draft. Give each create or add operation a stable request ID so a lost response cannot create duplicates.
- [ ] On add, load the selected rows on the server. Check ownership, images, content, destination and duplicates again. If the selection would change, show the revised list before adding. Create a new stack and its first cards in the same transaction. Keep unselected drafts. Remove a completed batch once every item is resolved. Do not archive it.
- [ ] Update [AI routes](../apps/server/src/routes/ai.ts) and the [draft store](../apps/web/src/lib/draftBoard.ts) to address a batch explicitly. Keep one paid run per user, budget checks and existing limits. Users can edit other batches while it runs. Ignore late output after discard. Limit undo to its batch. Keep generated content subject to the existing review step.

- [ ] **Design and motion check.** Repeat the [AI Assist flows](../apps/web/e2e/ai.spec.ts) with delayed responses. On reopen, show saved work without a flash of an empty editor. Redo keeps the active row open. A late response from another batch must leave the visible row, keyboard and scroll position alone.

**Pass condition.** Upgrade the fixture, reopen two batches on different devices, interrupt a run, retry an add and verify the exact saved cards, remaining items, notes and images. No extra model call occurs.

## 2. Make deletion recoverable

### Storage and migration 14

- [ ] Add `trash_events` with owner, actor, source label, deletion time, expiry and event type. Link affected cards, stacks and draft batches to an event. Index event lookups, expiry and active library queries. Keep the original rows while recoverable. This uses more disk space but retains IDs, images, schedules and review links.
- [ ] Make active records the default in library queries. Audit [study planning](../apps/server/src/services/studyPlan.ts), queues, review and undo, search, stack counts, forecasts, maturity, presets, transfer, duplicate checks, AI examples, media access and direct ID lookups. A hidden card must also reject late writes from an open tab or the offline retry queue. Settle stale retries with a visible message and prevent endless replay.
- [ ] Preserve historical review counts, streaks and today's used limits. Keep the existing rules for clearing history. Trash cannot recover intentionally cleared history, accounts, credentials or connections.
- [ ] Move a stack and its active cards together. A card already in Trash keeps its original event and expiry. Before permanently removing a parent stack, detach or retain a hidden parent for independently recoverable cards. A cascading database delete must never shorten their recovery period. A waiting draft whose destination disappeared must ask for a new one.

### Recovery experience

- [ ] Add **Trash** to the main menu for all users. Group by deletion event, show source, count and remaining time, and expand groups for individual recovery. A single card goes straight to Trash with **Undo**. Confirm bulk and stack moves first. A discarded batch is one recoverable item. Individual exclusions use undo within the batch.
- [ ] Add owner-only web routes to list, inspect, restore selected items, permanently remove selected items and empty Trash. Require explicit confirmation for permanent removal. Use the restore service for immediate undo and activity history too. Never expose permanent removal through MCP.
- [ ] Keep the original due dates, review links, suspension, images, stack settings and instructions. Overdue cards stay overdue. If the original stack is unavailable, let the user restore it or choose another destination. Offer an available name if a stack name conflicts. Explain any missing preset before falling back to the default. Restoring a group must skip cards already recovered elsewhere.
- [ ] Default to 30 days. Let the administrator set retention. I propose fixing the expiry at deletion so a shorter setting cannot silently erase older entries. Check expiry on access and purge in bounded batches through [scheduled cleanup](../apps/server/src/services/cleanup.ts). Handle downtime, repeated cleanup and interrupted removal.
- [ ] Update immediate [media cleanup](../apps/server/src/routes/media.ts) and scheduled cleanup together. Keep files referenced by active content, Trash, drafts or valid undo records. Delete files only after the database change commits and the last reference is gone. Permanent removal must invalidate related undo copies. Preserve historical review rows when the card link is cleared.
- [ ] Include recoverable data and media in backups, separate active and trashed counts, and keep original expiry on restore. Explain that emptying Trash does not erase older backup files. Exclude Trash from normal JSON and CSV exports.

- [ ] **Design and motion check.** Match Stack Index rows, existing confirmation sheets and Undo messages. Update the single-card confirmation expectations in [layout](../apps/web/e2e/layout.spec.ts), [motion](../apps/web/e2e/motion.spec.ts) and tap-area tests. Preserve the sequence where a row fades before its space closes. On Undo, open space before revealing the row. Check immediate Undo, a failed move, the last item, partial restore and Back. Keep confirmations for bulk actions, stacks and permanent removal.

**Pass condition.** Test partial restore, independent expiry of parent and child, lost destinations, name collisions, shared images, stale review submissions, backup restore and a cleanup restart. Verify past statistics before and after permanent removal.

## 3. Deliver the Drafts inbox and manual entry

- [ ] Keep **Manual** and **AI Assist** in Add Cards. Add a **Drafts** header button with the waiting card count. Hide it when the inbox is empty and both integrations are off. Keep it reachable for notes-only batches. Show new arrivals on Home with a dismissible notice. Never interrupt Study.
- [ ] List batches newest first with title, destination, count, source and relative time. Open the existing inline editor for the chosen batch. Reuse its editing, image, hint and Cloze behaviour. Keep the primary action reachable above the phone keyboard. Support keyboard use, screen readers, reduced motion and all five themes.
- [ ] Preserve the one-tap **Add Card** flow. A secondary **Save Draft** keeps the item, clears the editor and starts another card in the same manual batch. A change of stack starts a separate batch for subsequent cards. Allow an explicit new batch. Keep the current manual destination separate from AI Assist.
- [ ] Autosave non-empty work, including a back, hint or image alone. Coalesce typing, flush on switching screens and persist unsent changes locally per account for retries. Restore the last acknowledged state on another device. Show **Saving**, **Saved** or **Waiting for connection** accurately. Clear the local copy after acknowledgement and on sign-out. Warn before discarding unsynced work. Keep private data out of the service worker cache.
- [ ] Resume unfinished work from Drafts. Do not silently reopen a card from another stack. Sequence uploads and saves so late responses cannot overwrite a newer editor, recreate an added draft or lose an image. An empty editor creates no inbox entry. A failed add keeps the full draft.
- [ ] Distinguish **Keep for later** from **Exclude**. Retain the former after adding selected cards. Offer undo for the latter and show how many will be discarded before finishing. Exclude existing destination duplicates by default with an override. Flag repeats within a batch. Warn about duplicates in other pending batches for the same destination.
- [ ] With AI enabled, allow users to refine a manual or assistant batch explicitly. Explain which content goes to the provider. Preserve Draft More, Ask for a Change, Redo, Undo Change and progress after navigation. With AI disabled, keep all non-AI draft actions available.

- [ ] **Design and motion check.** Fit Back, title, mode switch and Drafts at the narrowest width without squeezing tap areas. Keep Add Card dominant and stable when Save Draft becomes available. The first autosave must never shift the editor or replay the card animation. Check count changes across digit widths. Preserve the [flight into the stack](../apps/web/e2e/create.spec.ts) while Add Card saves. On success, roll the count and deal the next card. On failure, return the original card with its contents intact. A saved draft must never look like a card entering study.
- [ ] Open a batch, edit the last row with the keyboard open, add part of the batch and return. Check the remaining rows, inbox scroll position and focus. Test the first incoming batch and the last batch leaving. Avoid showing two counts for the same drafts.

**Pass condition.** Extend [browser tests](../apps/web/e2e/) for reload, phone backgrounding, a second device, interrupted uploads, tab switching, offline retry, partial add, discard and restore. Test Manual alone, AI alone, MCP alone and both integrations together. Confirm no extra tap on the normal manual flow.

## 4. Connect an assistant securely

### Transport and discovery

- [ ] Add a server module under `apps/server/src/mcp/`. Verify the maintained TypeScript MCP SDK and an embedded OAuth authorization library against Node 24, Hono, SQLite persistence, the required protocol versions and the Docker build. Pin tested versions in the lockfile. Record gaps before relying on any optional feature. Use library implementations for protocol and authorization handling.
- [ ] Mount Streamable HTTP at `/mcp` before the web fallback in [index.ts](../apps/server/src/index.ts). Serve protected resource metadata at `/.well-known/oauth-protected-resource/mcp` and authorization server metadata at `/.well-known/oauth-authorization-server` for a root issuer. Build public URLs from `APP_URL`. Keep HTTPS for deployment and localhost for development.
- [ ] Target the [2026-07-28 transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) and [version discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle). Test `server/discover`, request metadata, headers, errors and cancellation. Add a separate compatibility path for [2025-11-25 clients](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) using initialization and negotiated capabilities. Advertise only tested versions and features.
- [ ] Enforce origin validation, rate and body limits, and correct HTTP errors on these routes. Preserve existing browser cross-origin protections. Add the [restore gate](../apps/server/src/services/restoreMode.ts) to all new database routes and pause cleanup during restore. Update the [development proxy](../apps/web/vite.config.ts) and [service worker](../apps/web/public/sw.js). Exclude MCP, discovery, OAuth and approval pages from caching and offline shell fallback. Never put tokens or pending action contents in logs.
- [ ] Test discovery and callbacks behind a reverse proxy and a tunnel. Document that a hosted assistant needs a route to the server. A private instance can use a client on the same network. No new listening port is needed.

### Authorization and migration 15

- [ ] Follow [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) and [OAuth security guidance](https://www.rfc-editor.org/rfc/rfc9700.html). The existing browser session identifies the user on reverb's consent page. Require passkey sign-in if needed. The MCP endpoint accepts access tokens scoped to this server. Keep session cookies and AI keys out of tool calls.
- [ ] Support automatic client setup through client ID metadata documents and compatible dynamic registration for older clients. Allow pre-registration where necessary. Validate registered redirect addresses. Bound external metadata fetches and block unsafe destinations, redirects and private network access per [MCP security guidance](https://modelcontextprotocol.io/specification/latest/basic/security_best_practices). Rate-limit registration. A registered client has no account permissions until consent.
- [ ] Use authorization codes with PKCE S256, which ties the code to the client that started sign-in. Bind consent to the requesting client, redirect address, account, requested permissions and resource. Preserve state, validate the issuer and target resource, enforce single-use short-lived codes, rotate refresh tokens and revoke a token family on reuse.
- [ ] Persist instance and member switches, registered clients, connections, allowed operations, stack selection, grant revisions and token records. Store opaque credentials as protected digests. Derive separate keys from `REVERB_SECRET` where needed. Keep expiry and revocation enforceable after restart. Never expose a list of members' cards to an administrator through MCP.
- [ ] Remove credentials, live grants, registrations requiring secrets, pending approvals, temporary permissions and retry records from backup copies and staged restores. Require reconnection after restore. A restored activity entry can keep its source label without restoring access. Test that old tokens fail after restore.

### Settings and consent

- [ ] The administrator enables MCP for the instance and can disable a member. Members manage only their own connections. Disabling access or removing an account revokes affected grants, pending writes and temporary permissions. Re-enabling requires fresh consent.
- [ ] In **Settings → Connections**, show the server URL with Copy, connected apps, granted permissions, stack selection, recent activity and Revoke. Consent must explain which data leaves reverb. Show the client identity and source domain. Treat an app-supplied display name as unverified.
- [ ] Default to **Selected stacks** with no preselected private content. Also offer **All stacks** and **All except selected stacks**. Explain that both include future stacks. Show what happens to a stack created by a restricted assistant. For connections limited to selected stacks, I propose adding the new stack to that selection only if the owner agreed to this during setup.

- [ ] **Design and motion check.** Follow the existing Settings rows, toggles, sheets and passkey screens. Open Settings on a slow connection. Sections must stay in place as connection data arrives. Check the desktop section marker and phone navigation, long client names and domains, cancellation and return from sign-in. Compare the disabled state with the original Settings layout.

**Pass condition.** Test first connection, refusal, refresh, expiry, revoked access, member disable, restore and two simultaneous users. Check wrong client, redirect, resource, origin, code reuse and missing scopes with local test clients. With MCP off, expose no working registration, grant or tool endpoint.

## 5. Enforce permissions and approvals

### Default policy

The user approves a maximum set of operations and stacks at connection time. Within that grant, **Off** denies a request, **Ask** requires approval and **Allow** runs it immediately. New operations default to Off. The last three rows below specify proposed defaults for cases not fully covered by the original permission list.

| Capability | Initial setting |
| --- | --- |
| Read permitted stacks and cards, read progress and statistics | Allow |
| Submit drafts, create stacks, free practice | Allow |
| Create cards directly, edit, move, suspend or resume cards | Ask |
| Submit scheduled ratings, change study options | Ask |
| Move cards or stacks to Trash | Off |
| Edit or discard a connection's own pending drafts, rename stacks, undo eligible actions | Ask |
| Attach images, import or export a stack | Ask |
| Read or modify another source's drafts, automatic grading | Off |

- [ ] Apply the intersection of instance, member, account, OAuth, connection, stack and operation permissions on every read and write. An approval can never override Off. Permission expansion requires fresh consent where the original grant is insufficient. Narrowing or revoking a grant takes effect immediately.
- [ ] Filter before sorting, counting, paging or computing statistics. Check both ends of a move, every member of a batch, the original and new destination of a draft, and every stack affected by a shared preset. Reject a mixed unauthorized write as a whole. Prevent hidden names, counts, duplicates, history and media from appearing in results or errors.
- [ ] Keep account management, passkeys, tokens, AI credentials, admin functions, backups, history clearing and permanent deletion outside MCP. Do not let a draft-only connection publish its own cards by accepting drafts. Saving cards always requires direct creation permission or the owner's action in reverb.

### Approval and activity records, migration 16

- [ ] Store pending requests, temporary grants, activity, undo data and completed operation receipts separately. Index them by owner, connection and expiry. Enforce a unique request ID per connection. Keep a request fingerprint so retries cannot change the approved arguments.
- [ ] Add owner-only web endpoints under `/api/connections` for permissions, activity and revocation, and `/api/approvals` for list, detail, approve and decline. The client can retrieve the outcome after a web approval without submitting the change again.

Follow this sequence for each proposed change.

1. Validate input, resolve the exact target IDs and build a plain-language summary on the server. Show counts, destinations and material edits. Use one decision for a batch. Offer the detailed review page when a summary is insufficient.
2. Store the pending action with its owner, client, connection, grant revision, normalized operation, affected record versions, expiry and unique request ID. Keep it outside a live database transaction while waiting.
3. For **Ask**, use [form elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) when advertised. This lets the assistant display a confirmation. Support the current input-required retry flow and the older interactive flow separately. Check capabilities instead of matching app names. A chat message saying “yes” or a model-supplied flag cannot approve a tool call.
4. If forms are unavailable, return a link to the exact request in **Pending Approvals**. Require sign-in as the owner. Opening a link changes nothing. Let the user approve or decline there and the client check status. A decline, cancellation or expiry ends the request without a write. Never retry a refusal through a different approval channel.
5. Offer **Allow once** and **Allow for one hour** for eligible operations. Restrict temporary consent to the same connection, capability and selected stacks. Keep permanent **Always allow** changes in reverb. A client can automate form replies, so the server cannot prove who clicked. Route initial consent and permanent permission changes through reverb. Keep irreversible deletion in Trash's web interface. When deletion permission is enabled, an assistant can only move items to Trash.
6. Recheck access, expiry, versions and exact targets at execution. If anything material changed, require a fresh review. Atomically consume the approval, make the change, write the activity record and save a retry result. A repeated request ID with different input must fail. Concurrent approvals or network retries must produce one effect.
7. Display changes by connection for 30 days. Store actor, action, counts, time, outcome and the minimum prior values needed for safe undo. Do not retain conversations. Undo only if affected records still match the resulting versions. Use Trash for recovery and the existing latest-review rule for ratings. Explain when undo is unavailable. Remove expired records, private pending payloads and unused media.

- [ ] **Design and motion check.** On reverb's approval page, expand a long batch, reverse a choice, expire the request during review and return to the list. Keep the decision buttons visible and stable. Never turn a focused Cancel or Decline button into Approve. Announce the outcome once. Check clarity and action order in assistant prompts. The assistant controls their appearance and motion.

**Pass condition.** Exercise all three permission states, all stack selectors, restricted statistics, cross-user IDs, changed permissions while waiting, unsupported forms, timeout, decline, replay, double tap, restart, one-hour expiry and undo after a later edit. Repeat each write with a simulated lost response.

## 6. Expose the library through MCP

Implement each group as a thin adapter around the services. The names below are proposed tool contracts. Publish input and result schemas, plain descriptions, examples and accurate read-only and destructive annotations. Enforce the policy independently of annotations. Use stable IDs, bounded pages and structured errors. Never ask a model to supply a user ID.

| Group | Proposed tools | Key checks |
| --- | --- | --- |
| Library | `list_stacks`, `get_stack`, `search_cards`, `get_card` | Search across permitted stacks, filter by state and return Basic and Cloze content faithfully |
| Progress | `get_stats`, `get_review_history`, `find_difficult_cards`, `get_forecast` | Match retention, daily counts, streaks, activity, maturity, stack health, due dates and the eight-lapse rule within scope |
| Drafts | `list_draft_batches`, `get_draft_batch`, `submit_drafts`, `update_drafts`, `discard_batch` | Separate batches by default, allow explicit append, preserve user edits and keep the original source after revocation |
| Cards | `create_cards`, `edit_cards`, `move_cards`, `set_suspension`, `trash_cards` | Preview batch changes, preserve existing schedules on normal edits and keep the Trash recovery path |
| Stacks | `create_stack`, `rename_stack`, `reorder_stacks`, `trash_stack` | Respect hidden stacks during reorder and disclose the affected card count before approval |
| Requests | `get_request_status`, `undo_action` | Restrict requests to their connection, keep approval decisions outside model-callable tools |

- [ ] Treat card text, file contents and connection labels as untrusted data. Keep them separate from instructions. Never expose API keys, unrelated draft notes, full conversations or private administrator data. Only return images with explicit access to their containing object.
- [ ] For an assistant with submit-only access, acknowledge its submission with a receipt. Do not return matches from other batches or private stack details. Keep sending proposed cards to Drafts distinct from deliberately using the direct creation tool. Built-in AI generation always goes through review.
- [ ] For scoped history, exclude entries that cannot be attributed to an authorized stack. State the scope of totals. Test a card moved between visible and hidden stacks, a deleted card, an inaccessible duplicate and a shared media reference.
- [ ] Test retries, partial failures and edits made while a batch awaits approval. One rejected item must leave an atomic batch unchanged. Confirm that a revoked connection's drafts remain available to their owner.

- [ ] **Design and motion check.** While a user edits a card or scrolls a list, deliver an assistant batch and a bulk change. Preserve the active edit and visible position. Update affected counts once. Avoid replaying screen entrances, animating every remote edit or stacking notifications. Check the return to Today after Undo.

**Pass condition.** From an assistant, submit a batch while the owner edits another, review and add it in reverb, then approve a bulk move and undo it. Compare results with the same workflow through the web app.

## 7. Complete the learning workflows

### Study and scheduling

- [ ] Add a migration for short-lived study sessions if they persist across requests in SQLite. Store the connection, current item, revision, review ID and expiry. Clear active sessions on revocation and exclude them from backup and restore. Let a user resume from the current due queue after expiry.

- [ ] Add `start_study`, `next_card`, `reveal_answer`, `submit_rating`, `undo_review` and `end_study`. Bind a session to a user, connection, allowed stacks, study mode and expiry. Use the existing [study planner](../apps/server/src/services/studyPlan.ts) and [scheduler](../apps/server/src/services/fsrs.ts). Preserve study-day boundaries, daily limits, per-stack presets, interval previews and repeat timing.
- [ ] Return the question first, then reveal the answer and optional hint or image when requested. Support flip and typed recall with the shared text rules. Keep Free Practice independent of scheduling. Do not let a client submit ratings for an arbitrary card outside its active session.
- [ ] **Manual** lets the learner choose the rating. **Assisted** is the default and asks the learner to confirm or correct a suggestion. **Automatic** requires explicit opt-in and rating permission. A one-hour grant can remove repeated permission prompts. It does not silently turn on automatic grading. If the client cannot collect the required choice, use the pending request page or leave the review unrecorded.
- [ ] Reuse the [review route's](../apps/server/src/routes/study.ts) unique review IDs and latest-review undo checks. Reject a stale rating after another device reviewed, edited, suspended, moved or trashed the card. Show how to refresh the session. Test concurrent submission with the [web retry queue](../apps/web/src/lib/offlineQueue.ts). Preserve valid queued reviews and never reschedule the same answer twice.

### Study options, media and portability

- [ ] Add `list_presets`, `create_preset`, `update_preset`, `delete_preset` and `set_stack_options`. Keep the default preset protected. Show affected stacks and daily limit changes. Reject changes affecting hidden stacks. Offer a separate preset for an authorized stack.
- [ ] Add `attach_image` and `get_image` for authorized cards and drafts. Use the existing 5 MiB limit, file validation, ownership checks and cleanup rules. Bound encoded request sizes separately. Do not fetch arbitrary external image URLs. Never return a reusable public media link.
- [ ] Add `preview_import`, `import_cards` and `export_stack` using the [JSON and CSV adapters](../apps/server/src/services/transfer/index.ts). Preserve the 5,000-card import limit, suspension and skipped-row reporting. These formats exclude images. Bind approval to the exact previewed content and destination. Treat a full export as a separate permission. Use a bounded transfer or an authenticated download when a file exceeds the client's response limit.
- [ ] Apply user and connection rate limits and data size limits before expensive work. Test with the largest supported batches and concurrent phone reviews. Record query times, database growth and cleanup duration on the same fixtures before and after the change. Use these results to set documented defaults.

- [ ] **Design and motion check.** During a flip, swipe and final rating, simulate an external change or incoming draft. Keep Study free of interruptions. Show any required conflict message at a safe stopping point. Verify the last card and rating keys leave together, then check the return to Today. Test image loading and import progress for layout shifts.

**Pass condition.** Run each grading mode and Free Practice against the same controlled review times as the web tests. Compare review rows, next due dates, limits and undo. Round-trip a JSON and CSV stack. Verify an image-only card, unauthorized image request and unsupported file type.

## 8. Verify and release

- [ ] **End-to-end design review before each release.** Repeat the step 0 journeys with features off and on. Follow a card from creation through review, Trash, restore and Back. In the MCP release, repeat with an assistant submission and approval. Compare the transitions between screens as well as each screen. Review the phone keyboard and installed app on a real device when available. The [automated phone and desktop projects](../apps/web/playwright.config.ts) both use Chromium. Record any untested device or browser explicitly.

### Automated checks

Use Node 24 or later and the repository's [development instructions](development.md). Build before tests because the server suite runs compiled files and browser tests start the built application.

```sh
npm run typecheck
npm run build
npm test
npm run test:e2e
```

- [ ] Add tests beside the current database, server route, service, shared and web tests. Add Playwright scenarios for Drafts, Trash, Connections, passkey consent, approvals and recovery. Exercise phone and desktop sizes. Verify keyboard focus, touch targets, theme contrast and reduced motion.
- [ ] Use local test clients with and without elicitation, both protocol versions, two accounts and separate connections to one account. Simulate expiry, timeouts, retries, revoked grants and server restarts. Keep these tests independent of paid AI providers and third-party accounts.
- [ ] Run the [Docker image smoke check](../scripts/smoke-test-image.sh) with the candidate image tag and verify a single-port deployment behind HTTPS. Include blocked origins, rate limits, large payloads, private routes, disabled MCP and failed restore. Confirm the web shell still opens offline without caching any consent, token or personal data response.
- [ ] Test real clients where accounts are available. Start with Claude, ChatGPT and one developer client such as VS Code. Record product, version, plan, transport, authorization, form support, fallback and observed results. Verify the [OpenAI form extension](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md) separately if needed. Do not label an untested client compatible.

### Upgrade and recovery rehearsal

1. Save a verified pre-upgrade backup and a consistent copy of the previous data volume while writes are stopped. Keep the previous image and existing secret available separately. The app backup excludes credentials. Allow space for both copies and retained media.
2. On a disposable copy, run each release's migrations. Compare row counts, content, schedules, daily limits, images, links and unfinished work. Reopen with an old browser tab. Verify it cannot overwrite new batches or bypass recovery.
3. Create and restore a new backup. Restore a pre-upgrade backup too. Verify old sign-in links, MCP tokens and pending writes cannot reactivate. Check that backups do not revive permanently removed data through an undo payload. Explain that an older backup can still contain previously deleted content.
4. Simulate a migration failure, interrupted cleanup and low disk space. Confirm transactions roll back and startup reports the problem. For an MCP-only incident, disable MCP and revoke grants while keeping web study available.
5. For a database rollback, stop writes, preserve the failed volume for diagnosis and restore the matching pre-upgrade volume and image together. Never run the old image on a newer schema. Document that reverting the volume loses changes since the snapshot. Verify sign-in, drafts, media and review counts before reopening access.

### Documentation and acceptance

- [ ] Update Help, [README](../README.md), [AI Assist](ai-generation.md), [deployment](deployment.md), [authentication](auth-and-admin.md) and [development](development.md) as the corresponding features ship. Add an MCP guide covering setup, connections, permissions, revocation, network reachability, compatibility and troubleshooting. Document retention, storage costs, backup privacy, manual draft sync and safe undo limits.
- [ ] Review proposed defaults for storage quotas, token and request lifetimes, newly created stacks and permissions added beyond the original list. Record the chosen values and the results supporting them before enabling MCP for users.
- [ ] Release Drafts and Trash only after upgrade and recovery tests pass. Release full MCP support only after steps 0–7, isolation tests, compatibility checks and rollback rehearsal pass. Document any unverified client or deployment combination. Keep optional embedded MCP Apps outside these release criteria.

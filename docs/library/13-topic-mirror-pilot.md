# Telegram forum mirror pilot

The opt-in pilot copies one explicitly pinned topic from one disposable private supergroup to another. A single preview and owner approval covers at most 20 ordinary posts. The topic starts empty on the destination. New copies receive new IDs and dates. The record identifies the source and destination IDs for verified copies.

The pilot preserves chronological order, plain internal replies, supported formatting and spoilers, native photos and videos, and albums of 2–10 items of a supported type. A video or document must be at most 25 MiB. A document must have a filename in Telegram. Native videos may have no filename. The pilot verifies the primary video reference, including an explicit cover and playback offset when present. Telegram manages any alternative video encodings. The adapter reuses existing MTProto media references for eligible, unprotected posts. It neither re-uploads files nor renames them. Links embedded in the text stay literal. Posts with unsupported entities or media, cross-topic replies and protected content fail preflight. Both groups must be private forums owned by the enrolled test account.

## Prerequisites

Use a separate Access-protected Pages preview and an isolated, single-replica Node adapter with persistent session storage. Configure the existing [MTProto sandbox](07-mtproto-sandbox.md), including the private service connection, the operator identity and the adapter's encrypted session. Keep the broadcast channel configured for the existing enrollment and inventory flow.

Create two disposable private supergroups with topics enabled. Create one topic titled exactly `RHEA Mirror Test` in each group. In the source topic, publish an original photo with a bold caption, a plain reply with a spoiler, and an album with two small original documents. Keep the destination topic empty. Copy each topic's link to obtain the bare supergroup ID and the topic ID. Create a private invite for each exact group and verify the enrolled account is its owner.

Set these values in the **private Node adapter environment**, on Railway or the equivalent Docker host.

| Variable | Value |
| --- | --- |
| `RHEA_TELEGRAM_MIRROR_MODE` | `synthetic` |
| `RHEA_TELEGRAM_MIRROR_SOURCE_ID` | Bare numeric ID of the source supergroup |
| `RHEA_TELEGRAM_MIRROR_SOURCE_INVITE` | Private invite URL for the source supergroup |
| `RHEA_TELEGRAM_MIRROR_SOURCE_TOPIC_ID` | Numeric ID of the source test topic |
| `RHEA_TELEGRAM_MIRROR_DESTINATION_ID` | Bare numeric ID of the second supergroup |
| `RHEA_TELEGRAM_MIRROR_DESTINATION_INVITE` | Private invite URL for the second supergroup |
| `RHEA_TELEGRAM_MIRROR_DESTINATION_TOPIC_ID` | Numeric ID of the destination test topic |

Set `RHEA_TELEGRAM_MIRROR_MODE=disabled` to pause the pilot and keep its settings, or leave all mirror variables absent. Invalid mirror-only settings disable the copy pilot at startup while the session and forum inventory remain available. Both routes use the existing Cloudflare Access and service authentication rules. No new D1 binding, Worker secret or Telegram API application is required. Never commit either invite or the configured identifiers. An embedding site must update its existing MTProto bridge and mount the middleware-protected `/api/rhea/anime-metadata` Pages Function alongside the updated Astro component.

## Mobile acceptance

1. Open **Telegram → Espelhamento por tópico → Preparar prévia**. Compare the pinned source and destination and review the post IDs in chronological order.
   If preflight fails, the panel identifies the source or destination and reports a fixed reason for the failed check. If a specific post fails validation, the panel shows its ID and the reason. The mirror uses the separate `RHEA_TELEGRAM_MIRROR_*` settings. The original broadcast settings still serve the earlier inventory and staging pilot.
2. Tap **Aprovar cópia**, then **Continuar cópia**. Only the second action requests publication. Wait for all posts to be verified. **Pausar após o lote atual** stops the browser loop after the pending request.
3. In Telegram, compare the bold caption, spoiler reply target, album order, filenames and displayed file sizes. Open each document in the destination topic. The adapter checks media identity, name, size, MIME type, caption entities, order, album membership and reply mapping. It samples up to one 4 KiB chunk of each destination attachment. This is an accessibility check, not a full media backup audit.
4. For an interruption trial, start with a new destination group and test topic, complete at least one verified unit, pause and reload. Select **Consultar progresso** and **Continuar cópia**. Confirm that no verified unit is republished. During another synthetic run, add an unexpected post to the destination before continuing and confirm the changed snapshot blocks further writes.
5. Open **Consultar dados de anime**, enter a public title and open the provider record. The lookup sends only the manually entered title to the public AniList API. It shows up to six candidates and offers links to available covers. It needs no provider credential and does not store or apply a match. The inventory sums the available byte counts for loaded document posts. It groups by work and section only for unambiguous filename matches in the browser-local Markdown. Unmatched filenames and tag-only suggestions never assign bytes to a work or season automatically.

## Recovery and later rollout

A private journal next to the encrypted session retains the approved fingerprint, intent, server receipt and verified progress. It excludes source text, filenames, credentials, invite links and media. Keep the persistent volume. A known receipt can be reverified after restart. An attempt with a missing receipt locks the destination run for manual inspection. Retain the journal and both topics. Do not clear the journal and rerun against that target. Only use a fresh disposable destination topic for a new pilot.

The scale-out decision comes after the live disposable test. Qualify bounded pagination on both sides, one persistent job per destination, durable resume across larger catalogs, new-publication detection and cross-topic scheduling before enabling any real mirror. Maintain retained versions in the reserve group. Replication does not grant cleanup permissions or provide an off-Telegram copy of the media.

References: [Telegram media reuse](https://core.telegram.org/api/files#resending-existing-files), [Telegram reply placement](https://core.telegram.org/constructor/inputReplyToMessage), [AniList authentication](https://docs.anilist.co/guide/auth/), [AniList terms](https://docs.anilist.co/guide/terms-of-use).

## Two-destination pilot with existing large files

Keep the existing `RHEA_TELEGRAM_MIRROR_SOURCE_*` variables for the disposable source. Use the existing
`RHEA_TELEGRAM_MIRROR_DESTINATION_*` variables for the private backup supergroup and its empty topic.
The second topic in the source group shares the source group ID and invite, so it needs only its topic ID.

| Variable | Value for the two-destination pilot |
| --- | --- |
| `RHEA_TELEGRAM_MIRROR_MODE` | `synthetic-dual` |
| `RHEA_TELEGRAM_MIRROR_LOCAL_TOPIC_ID` | ID of the empty `RHEA Organized Test` topic in the source supergroup |
| `RHEA_TELEGRAM_MIRROR_DESTINATION_TOPIC_ID` | ID of the empty `RHEA Backup Test` topic in the separate backup supergroup |

The source topic remains `RHEA Mirror Test`. Use fresh destination topics, including a fresh backup topic if
a previous single-destination pilot already used it. The original `synthetic` mode still supports the old
one-destination pilot. Install the matching protected web bridge before the adapter.

Review both topic names and the original publication order in the preview. The owner approves once for both
destinations and separately starts copying. The adapter publishes in the organized topic and verifies each
mapping before it starts the backup topic. Both sets of receipts are visible separately. New dual-pilot
approvals reserve the organized topic on the adapter volume, even when another run proposes a different
backup. Reservations survive restarts. Use a fresh organized topic for another pilot. Recovery stops a run
with an unknown send receipt and prevents a blind resend. The test remains capped at 20 source posts and
requires both destinations to be empty at approval. The original posts remain accessible.

The dual adapter passes the existing Telegram photo and file references to `sendMedia` or `sendMultiMedia`.
The file limit is 4 GiB (4,294,967,296 bytes). A compressed archive is copied as one file. Railway, or another
trusted MTProto host, submits API requests and stores the checkpoint. The browser and adapter do not upload,
download, decompress or recompress media in this mode. Verification compares destination message IDs,
order, replies, album membership, captions, caption placement and media metadata, including the identity and reported byte size
of each document. A result in the protected panel represents Telegram-side verification. Open a large
authorized synthetic file in the Telegram app from both destinations before treating the real-size test as passed.

The dual run republishes the existing sequence into two new topics. Supported metadata and files are
preserved. A broad rollout with chosen titles, new ordering across many topics, live synchronization, or
an independent media backup is a separate phase.

## Read-only organization preview

Open **Telegram → Arquivos por tópico**, load an authorized topic, and choose **Organizar arquivos deste tópico**. The browser groups loaded documents by title and season using exact Markdown matches, explicit series headings, or filename episode markers. Unassigned files and partial snapshots remain visible as review counts. Without an explicit episode marker, the preview leaves the episode number unconfirmed.

Review the title field before requesting candidates. Only that title goes to the existing AniList endpoint. Choose the exact work or edition to see a suggested alphabetical topic, numerical episode order, and sample caption. Duplicate episode slots, conflicting albums, and incompatible episode counts are flagged for review. The suggestion preserves original filenames and does not persist provider data, modify Telegram, or enter the copy approval flow.

If the AniList search is refused, unavailable, or rate limited, the panel shows the reason and offers **Usar título sem metadados**. This keeps episode ordering, byte totals, and destination checks available without treating a manually entered title as provider metadata. The forum resolver accepts **Letter T**, **Letter "T"**, and **Letra T** as labels for T.

## Approved organization pilot

Use only disposable forums with synthetic files to qualify this path. Set
`RHEA_TELEGRAM_ORGANIZE_MODE=approved-pilot` on the Node adapter with the existing
`RHEA_TELEGRAM_FORUM_ID`, `RHEA_TELEGRAM_FORUM_INVITE`,
`RHEA_TELEGRAM_BACKUP_FORUM_ID` and `RHEA_TELEGRAM_BACKUP_FORUM_INVITE`. The account must
own both groups. This setting is independent of the fixed-topic mirror variables. The default
leaves organization writes disabled.

From an authorized source topic, load its complete inventory and confirm one work or title.
Choose **Conferir destinos → Revisar publicação → Aprovar cópia**. The review shows both topic
names and the exact source IDs in publication order. **Executar cópia** is the only step that
sends files. This pilot accepts up to 20 selected documents in a source topic with at most 60
recent entries. Both destinations must be empty. A partial album, unsupported reply, protected
file or changed source blocks the operation. The backup uses the approved episode order.

The adapter reuses Telegram file references up to 4 GiB per document, preserves filenames and
original captions, and verifies the receipts and media metadata in both destinations. AniList
metadata informs the review. The adapter neither writes that metadata into the posts nor
changes or deletes the source. Destinations receive new Telegram message IDs.

The persistent session volume also holds one protected organization journal for the pilot.
After an interruption, reopen the same work and destinations to resume known receipts. If a
send happened without a trustworthy receipt, inspect Telegram and retain the journal for recovery.
The one-run journal deliberately prevents another pilot from starting against the same deployment
until the operator has reviewed the outcome and a subsequent rollout defines archival and replay.

AniList public lookup does not require an API key. The protected Pages endpoint accepts a
suppressed Origin only for an authenticated request with the same-origin browser Fetch Metadata
header. An upstream refusal remains visible and the confirmed-title workflow stays available.

## Alternate metadata and read-only letter reconstruction

MyAnimeList is the default metadata provider. Explicit choices on the device still apply.
An AniList link can look up one entry while keeping the preferred provider. Set the
`RHEA_MAL_CLIENT_ID` runtime binding in the protected Cloudflare Pages environment. The route
sends the registered application's Client ID only to the official MAL API and requests a bounded
set of public metadata. The Telegram adapter and Railway environment need no MAL settings.
See [MyAnimeList application settings](https://myanimelist.net/apiconfig).

In **Arquivos por tópico → Lista de nomes no Markdown**, open the latest correction file.
The reader accepts work headings and bare release filenames as well as the older Markdown
list format. The forum inventory and letter preview use the same reference. Exact matches can
supply a work name or season. A match by CRC alone remains a suggestion for review.
The Markdown stays in the browser and an unsuccessful import keeps the previous reference.

When the providers are unavailable, open the public AniList entry and choose **Preencher metadados**
in RHEA. The operator can enter the year, format, episode count, minutes per episode, studio, and
genres, and paste the public work link for attribution. The fields stay in the current browser
review and do not initiate a lookup. The operator still confirms that the edition matches the files.

To preview a rebuilt letter, keep the current alphabetical topic as a source and add a separate
topic named **Letter T [NEW]** in the same forum (substitute the desired letter). Select the
incoming work from Requests and check destinations. **Montar prévia da letra** reads the current
letter, combines its confidently recognized document groups with the incoming work, and displays
the resulting alphabetical series and numeric episode order. It flags ambiguous albums or
episodes, possible same-title duplicates, protected content, unassigned files, and covers or notes
that need association. The preview reads at most 20 pages from the current letter and labels a
partial result. It does not use the one-source publication pilot or copy into the backup forum.

## Approve a letter reconstruction

In an authorized disposable private forum, keep the current `Letter T`, place only the selected
incoming work in Requests, and create a separate empty `Letter T [NEW]`. The reconstruction uses
`RHEA_TELEGRAM_ORGANIZE_MODE=approved-pilot`, the same Access-protected session, and the main forum
configuration. A backup binding is optional: when the backup forum is configured, the reconstruction can
also copy into the backup group's empty `Letter T` topic as a second destination. The rollout must qualify publication with authorized
synthetic media before reading or writing real library content for this pilot.

After **Montar prévia da letra**, choose the insertion point before a specific publication in
the already ordered current letter, or choose the end. Use the first publication of the next
series, including its cover where applicable. The server reads the entire current topic, preserves
its order and supported publications, and inserts the selected incoming files at the confirmed
point. Identification warnings in the catalogue do not remove posts from this reconstruction.
An unsupported publication, broken reply dependency, split album, protected media or incomplete
snapshot stops approval. Preview, approval and execution are separate actions.

One reconstruction supports 1,800 source posts across the current letter and selected files from
Requests, plus up to 1,800 generated cover or sheet posts. The legacy insertion flow can still
select up to 60 incoming files per plan. The reader scans the newest 3,600 messages in Requests to
reach the oldest selected file. A file beyond that scan stops the preview with an explicit message.
The shared limits in `organization-contract.mjs` also determine the request, response and journal budgets.

The titular `Letter T [NEW]` and, when included, the backup `Letter T` must be empty and open at preview
and again at approval and before writing. Each destination is validated without sending anything, and
progress and receipts are kept per destination: the titular copy runs first, then the backup. The
plan completes only when both are verified. If the backup fails after the titular copy finished, the
titular receipts stay in the journal and only the backup resumes. Without a backup in the request the
reconstruction keeps the previous single-destination behaviour. A request that includes a backup while the
backup forum is not configured is refused with its own message and never falls back silently.

The target must be empty at approval. The durable journal
verifies copies by Telegram message ID and media metadata. It retains the originals and creates
new destination links, with the existing captions and filenames. Any uncertain receipt stops the
run. Reopen the same work, target and insertion point to verify or resume known receipts. This pilot
keeps one active reconstruction journal per deployment and archives verified runs before starting
a new letter. The copy still advances while a tab is open; there is no server-side runner yet.

A protected **Configurar MyAnimeList** form can supply a registered Client ID for the current tab.
The client retains it in memory, sends it only to the protected RHEA lookup, and clears it when
leaving the tab or reloading. The backend forwards it only as the official MyAnimeList API header.
For persistent server-side configuration, continue to use the `RHEA_MAL_CLIENT_ID` binding.

## Find an exact AniList edition and review the insertion

Use **Usar link ou preencher metadados → Buscar pelo link** with an official AniList anime page.
RHEA sends the numeric anime ID to the official API and presents the result for confirmation.
A direct ID avoids title ambiguity, but the API can still refuse the request. You can open the
same public entry and transcribe it, or display a screenshot locally as a reference. Paste a copied
image into the capture area or choose an image file. The screenshot stays in memory on the device
and is not used for automatic text recognition.

In the topic inventory or catalog, choose **Editar no catálogo** on a document. Select the series
and type, then save. Numbering and display labels are optional. Corrections are stored per
Telegram chat and post in the current browser. After reloading, read the topic again to see them.
Clearing site data removes these corrections. They affect the catalog view only.

For a reconstruction, choose the following work from the recognized titles, choose a specific
publication, or append at the end. RHEA shows the neighboring publications and avoids offering an
insertion within a known album. Server preflight still validates the position, ordered history,
and exact copy plan. A position offset in a later Telegram result is accepted when consistent with
the number already collected. An inexact result, a gap, or a changed topic still stops approval.

## Automatic alphabetical insertion

The forum catalog and the reconstruction preview use the same title extraction. Explicit series
headings, titled covers, known numbered filename formats, and exact user-supplied Markdown matches
are considered. A cover with an unconfirmed label can appear for review without assigning its
unknown files to a work. Posts remain visible when their title or episode cannot be determined.

When opening the organizer from Requests, **Planos por letra** lists every detected initial A–Z and the # group for other initials
and matches each one to the corresponding current topic and replacement. Review one of the
proposed plans to load that letter's history. All its detected series start selected and can be
unchecked. Each selection includes its detected seasons. Entries with different initials go
into their own plans. A closed current topic can still be read. The preview remains available
while the replacement topic is missing. A letter with no current topic starts directly from
Requests. RHEA creates its [NEW] topic if needed and verifies both writing destinations before
approval. The connected Telegram account must be the owner or have permission to manage topics
in the configured private forums.
An incomplete Requests inventory must be fully loaded before publication review.

After both copies show all publications verified, **Revisar exclusão na origem** opens the cleanup
form for the completed letter. Choose Requests, the old letter, or both. The reader uses the completed
journal to verify the copies again, checks the connected account's delete permission, and previews the
exact source message IDs for a separate confirmation. Cleanup preserves the [NEW] topic, the backup,
and any publications that were outside the verified plan. You can also close the old topic if it is
empty after cleanup.

Selecting a series in **Organizar por letra** queries the active metadata provider using its
detected title. A unique exact title match is shown alongside the selection. Ambiguous matches and
numbered later seasons can be reviewed using the per-work search. The preview remains available
if the provider refuses or limits the request.

Each selected work is inserted before the next confidently identified work, or at the end. The
planner preserves the current letter's chronology and sorts incoming episodes. The display lists the proposed
positions for review before approval. Partial history, a possibly repeated title, a reversal in
the existing alphabetical order, or an unidentified boundary requires review. The operator can
adjust a single work's placement without changing existing publication order. A different letter
has its own preview and destination. Reconstruction remains a separately approved operation.

After **Executar cópia**, a Telegram wait with a retry duration pauses the copy and displays a
countdown. The same tab resumes the approved run automatically after each wait. Keep the page open
for automatic continuation. Choose **Pausar retomada automática** to wait and continue manually.
If the browser reloads or closes during a wait, open Telegram in the same browser. The publication
panel shows the remaining time from the saved deadline. Select **Reabrir cópia salva** to reattach
the timer to the same approved plan. It continues when the original deadline passes. A deliberate
pause stays manual. The browser stores only the selection IDs, letter, deadline, and pause choice.
If browser site data is cleared, reopen the same work and plan manually.

The adapter journal stores waits reported during reading or sending in an approved copy and keeps
their original deadlines after an adapter restart. On an explicit send rejection, a retry uses the
same Telegram random IDs. Preview and approval still require user action. A missing receipt with no
explicit rejection still requires manual verification.

Intermediate organization and reconstruction receipts use the fresh origin and destination
snapshots already read during that step. Each send revalidates the topics before publication,
and completion still includes a second verification pass. This reduces full-history requests
without changing the published sequence or media references.

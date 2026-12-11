<p align="center">
  <img src="docs/brand/rhea-banner.svg" alt="RHEA: your Drive, within reach of your assistants, and no further." width="100%">
</p>

<p align="center">
  <a href="https://indiolibanes.dev/rhea/">Project page</a> ·
  <a href="docs/google-drive-oauth.md">Drive setup</a> ·
  <a href="docs/mcp-gateway.md">MCP gateway</a> ·
  <a href="docs/library/13-topic-mirror-pilot.md">Telegram Library</a> ·
  <a href="apps/web/MIRROR.md">UI mirroring</a> ·
  <a href="LICENSE">MIT License</a>
</p>

# RHEA

**A self-hosted workspace for private, custom digital libraries that you organize and manage.**

RHEA helps you organize private, custom digital libraries that you manage yourself, across Google Drive, MEGA and Telegram. It combines flexible file organization, an optional specialist anime library (with MyAnimeList as its default metadata provider), controlled Telegram publication workflows and a remote Model Context Protocol (MCP) gateway for assistants you authorize.

RHEA is software you deploy in your own infrastructure—not a hosted service that takes custody of your files. The web workspace, remote MCP Worker and isolated Telegram reader have distinct trust boundaries. This repository is the canonical source of the interface; other hosts consume verified mirrors.

> **Status: active development.** Drive, MEGA browsing, the MCP gateway, metadata providers and Telegram reconstruction are implemented in the codebase. Telegram publication remains a bounded, opt-in pilot that requires an authorized account, protected infrastructure and explicit approval. Repository implementation does not establish live deployment health or production readiness.

## Integrations

<p align="center">
  <a href="https://telegram.org/"><img alt="Telegram" src="https://cdn.simpleicons.org/telegram/26A5E4" height="36"></a>&nbsp;&nbsp;
  <a href="https://mega.io/"><img alt="MEGA" src="https://cdn.simpleicons.org/mega/D9272E" height="36"></a>&nbsp;&nbsp;
  <a href="https://drive.google.com/"><img alt="Google Drive" src="https://cdn.simpleicons.org/googledrive/4285F4" height="36"></a>&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://chatgpt.com/"><img alt="ChatGPT" src="https://cdn.simpleicons.org/openai/10A37F" height="36"></a>&nbsp;&nbsp;
  <a href="https://claude.ai/"><img alt="Claude" src="https://cdn.simpleicons.org/claude/D97757" height="36"></a>&nbsp;&nbsp;
  <a href="https://gemini.google.com/"><img alt="Gemini" src="https://cdn.simpleicons.org/googlegemini/8E75FF" height="36"></a>
</p>

Google Drive, MEGA and Telegram are storage/library integrations. ChatGPT, Claude and Gemini connect through MCP when the selected client supports the configured endpoint and OAuth flow. The anime catalog and MyAnimeList are specialized tools within the broader library workspace.

## Capabilities at a glance

| Area | Implemented capabilities | Boundary |
| --- | --- | --- |
| **Google Drive** | Browse, search, preview, download, upload and organize files. | Restricted to the authorized app tree; requires Google OAuth and Cloudflare. |
| **[Íris and character discovery](docs/drive-explorer.md#catálogo-do-drive)** | Identify characters, compare public references and teach Íris from owner-confirmed image names in the catalog and Íris workspace. | Lessons stay in the teaching browser. Visual similarity with real user libraries remains to be validated. |
| **MEGA** | Browse and search a shared folder, navigate subfolders and open files in the official client. | Read-only; share link and decrypted names are handled in the browser. |
| **Telegram Library** | Private forum inventory, A–Z catalog, episode grouping, duplicates, local corrections and Markdown reference imports. | Authorized reader only; incomplete inventories must be identified and resolved before publication. |
| **Anime metadata** | MyAnimeList (default), AniList, conditional InfoAnime cross-checks, per-work and batch lookup, manual review. | Public metadata only; provider availability and matches are not guaranteed. |
| **Telegram reconstruction** | Alphabetical plans from Requests and the current letter, metadata and caption previews, approved copying, backup verification and recovery. | Bounded pilot; empty destinations, supported publications and valid receipts required. Originals remain intact. |
| **Execution monitoring** | Per-destination verified progress, active stage, estimated remaining time when available, read/write request counts, wait countdown and cancellation controls. | Counts are operations, not media throughput; cancellation does not undo published messages. |
| **Remote MCP gateway** | Streamable HTTP, OAuth discovery, revocable read/propose/organize grants and scoped Drive tools. | No Telegram sessions or Google credentials exposed to assistants. |
| **Local MCP server** | Allowlisted project documentation over stdio. | Separate from remote integrations. |
| **Android alpha** | Access the hosted Drive, MEGA, Íris, Telegram and MCP modules, plus local Shaft migration and file shortcuts. | Hosted modules use the browser session and deployment permissions. |

## Telegram Library

Telegram's virtual catalog and physical publication remain deliberately separate. Catalog edits do not rename the underlying media or change the original message chronology. Reconstruction creates new Telegram messages in explicitly approved destinations.

### Workflow

The Library is organized into four progressive stages (Portuguese interface labels):

1. **Histórico** — connect the isolated reader, verify history and check MyAnimeList availability.
2. **Tópicos** — read the authorized forum topics, select Requests or another supported source, and load the current Markdown naming reference.
3. **Letra** — review detected works and seasons, choose the alphabetical letter, inspect insertion/order and build the preview. Review ambiguous filenames, releases, duplicates and incomplete history.
4. **Escrita** — review the destinations, import metadata and prepare captions, then explicitly authorize the write. Use **Refazer escrita** to retry preparation when necessary. A failed or empty MAL import must not silently become a plain copy.

For a two-destination reconstruction, the typical topology is:

| Role | Example |
| --- | --- |
| Incoming publications | Requests |
| Existing alphabetical source | Letter K |
| Organized destination (same forum) | Letter K [NEW] |
| Backup destination (separate private forum) | Letter K |

RHEA reads Requests through the last page before choosing the destination. If no matching files are identified, it prepares only the [NEW] topic in the primary forum and reports the backup status. An open, empty Letter topic receives only the matching Requests files. When the current topic has publications, RHEA combines those publications with the matching Requests files in [NEW]. A closed current topic remains readable and uses [NEW] for writing. When several topics match as the current letter, the operator selects the source. The # category is for titles that start with a digit.

The reader can create missing destinations or reopen a uniquely matched closed destination whose history is empty. Both copy destinations must be empty at preflight and approval. The reader verifies the organized copy before continuing to the backup and records evidence per destination. A completed letter can be reconstructed again once the applicable destinations are empty and a fresh plan is approved.

The activity dashboard reports the active letter, destination, verification counts, progress, estimated remaining time when available and Telegram-request read/write counts. Telegram-imposed waits have a countdown. A known approved operation can be reopened using its saved state; an uncertain send receipt requires manual inspection rather than blind resending. Cancellation is a stop/recovery control, not rollback or deletion.

### Metadata and naming

- **Markdown reference:** imports the operator's naming corrections and helps associate release filenames with the correct work/season. Exact matches are stronger than CRC-only or ambiguous suggestions. The reference stays in the browser.
- **MyAnimeList (MAL):** default provider. Configure the protected Pages binding `RHEA_MAL_CLIENT_ID`, or use the temporary in-tab configuration where available. The persistent Client ID belongs to the web environment, not the Telegram reader.
- **AniList:** alternate public provider, including direct entry lookup from an official anime URL.
- **InfoAnime:** conditional second opinion when MAL leaves missing metadata or a release/fansub association needs review; conflicting matches remain visible rather than silently replacing a selected entry.
- **Publication preparation:** review names and metadata sheets before authorizing the write. Supported native Telegram caption entities are preserved by the reader; invalid ranges, unsupported entities and protected content can block preflight.

### Limits and safety

The earlier three-post staging and disposable forum mirror pilots remain available as separate qualification paths. Letter reconstruction is governed by its own limits: up to **1,800 combined source publications** per plan, with a legacy insertion limit of 60 selected Requests files and a scan budget of 3,600 recent Requests messages. Titles starting outside A–Z use the **#** topic. See the current [organization contract](apps/web/src/rhea/library/organization-contract.mjs) and [forum mirror and reconstruction runbook](docs/library/13-topic-mirror-pilot.md) for operation-specific bounds.

Eligible media can be republished through existing MTProto references without downloading or recompressing it. The documented dual pilot supports files up to 4 GiB; Telegram restrictions and the selected operation's validation still apply. New messages have new IDs and dates. A Telegram backup topic is not an independent off-platform backup.

RHEA does not bypass forwarding restrictions, rename Telegram media files, automatically delete source posts, perform unrestricted channel-wide reordering or expose account credentials to assistants. Use only material you own or are authorized to republish.

## Architecture

| Component | Purpose |
| --- | --- |
| [Web workspace](apps/web) | Astro interface, Cloudflare Access boundary, Drive explorer, connection settings and Telegram Library views. |
| [Remote MCP implementation](apps/web/src/rhea/mcp) | OAuth, scoped Drive tools, grant enforcement and the remote gateway runtime. |
| [D1 migrations](apps/web/mcp-gateway) | Gateway credentials, approvals, Drive links and Library schema, applied in numerical order. |
| [Telegram Library UI and planner](apps/web/src/rhea/library) | Catalog, metadata enrichment, Markdown imports, letter planning, caption preparation and execution monitoring. |
| [Isolated MTProto adapter](apps/web/telegram-mtproto) | Enrollment, private channel/forum inventory, approved copy pilots, reconstruction, persistent journals and verification. |
| [Metadata API](apps/web/functions/api/rhea/anime-metadata.js) | Protected MyAnimeList and AniList lookups; [InfoAnime cross-check](apps/web/functions/api/rhea/infoanime.js) is separate. |
| [Interface mirror tooling](apps/web/MIRROR.md) | Canonical UI manifest, host-owned configuration and SHA-256 verification. |
| [Bot API sandbox Worker](apps/web/telegram-worker) | Independent read-only bot/channel connection diagnostics. |
| [Local MCP server](apps/mcp) | Stdio documentation access. |
| [Android alpha](docs/android-alpha.md) | Android workspace and local tools. |

The main workspace is served at `/rhea`, with the standalone Library at `/rhea/library` and protected web APIs under `/api/rhea/*`. A separately deployed HTTPS Worker serves the remote MCP endpoint at `/mcp`.

The **MEGA** tab at `/rhea/mega` accepts a complete, unprotected folder share link, including its decryption key. Anyone with that link can access the shared folder. The browser sends the folder handle directly to MEGA's API and uses the key locally. No MEGA account credentials, server setup or MCP grant are needed. For a smoke test, share a folder with disposable files in MEGA, paste its link, navigate a subfolder, open a file and disconnect.

**Each self-hosted installation has its own URLs and credentials.** In the protected workspace, use the displayed MCP URL when connecting an assistant. Do not assume that the public project-page URL is an MCP endpoint. Existing connections may retain the former **Horologiarius Relay** name; tool availability depends on the current gateway deployment, client allowlist and granted permissions.

## Canonical interface and host mirroring

Edit the web interface in RHEA first. The Private workspace currently consumes a mirror; a dedicated portfolio subdomain is a future host, not a prerequisite for using RHEA.

The [mirror manifest](apps/web/ui-mirror.json) defines shared files. Host-specific API prefixes, request headers, browser storage prefixes, page labels and build routing are configured through [host.mjs](apps/web/src/rhea/host.mjs) and [host-site.ts](apps/web/src/rhea/host-site.ts). Authentication, bindings, Drive roots and server-side integrations remain host-owned.

From a clean RHEA checkout, run the mirror script from `apps/web` against the intended host workspace:

~~~sh
node scripts/mirror-ui.mjs /path/to/host
~~~

The script records the source commit and per-file SHA-256 hashes in `rhea-mirror.json`. The host runs `node scripts/verify-rhea-mirror.mjs` in CI to detect local divergence. See the [mirror runbook](apps/web/MIRROR.md) before creating a host PR. A UI mirror does not deploy or upgrade the remote reader or other server components.

## Getting started

### 1. Explore and test the web interface locally

Use Node.js 24 for parity with the project's development and Telegram runtime requirements.

~~~sh
cd apps/web
npm ci
npm test
npm run dev
~~~

Open the local URL printed by Astro. You can inspect the interface and synthetic Library catalog without connecting a real Drive or Telegram account. Live Google OAuth, Access verification, uploads and MCP authorization require deployed infrastructure.

To run the separate local documentation MCP tests from the repository root:

~~~sh
node --test apps/mcp/tests/rhea-mcp.test.mjs
~~~

### 2. Deploy the Drive workspace and MCP gateway

1. [Deploy the Astro workspace](docs/google-drive-oauth.md) to your own Cloudflare Pages project and protect it using Cloudflare Access.
2. Configure a Google Cloud OAuth web client with the `drive.file` scope and the exact Pages callback path `/api/rhea/callback`.
3. [Deploy the remote MCP gateway](docs/mcp-gateway.md) on an HTTPS Worker. Bind the **same D1 database** to Pages and the Worker, then apply the SQL migrations from [`apps/web/mcp-gateway`](apps/web/mcp-gateway) in numerical order.
4. Configure the required per-environment variables and secrets using the linked setup guides. Keep the Google OAuth client secret, MCP encryption key, cookie key and client allowlist out of source control.
5. Connect Google Drive in the workspace, test the authorized folder and [authorize each assistant](docs/assistant-connections.md). Review its tool list and grant only the required permissions.

Google Drive connection persistence, token renewal and revocation are described in [persistent connections](docs/persistent-connections.md).

### 3. Optional: qualify the Telegram Library in a test environment

Telegram uses a **separate** authentication, hosting and security boundary. It is not enabled merely by configuring Google Drive or the MCP Worker.

1. Read the [Telegram architecture](docs/library/02-architecture.md), [security and recovery model](docs/library/03-security-and-recovery.md) and [MTProto sandbox runbook](docs/library/07-mtproto-sandbox.md).
2. Provision a dedicated private test channel with original sample posts and a restricted test account.
3. Deploy the isolated Node adapter using the [Docker/Tunnel setup](docs/library/09-mtproto-host-setup.md) or the [Railway alternative](docs/library/10-railway-deploy.md). Railway is a private runtime for the reader; it does **not** replace Pages, Access or the MCP gateway.
4. Protect the adapter behind its dedicated service-authenticated connection. Configure the matching bridge on the protected Pages environment and verify login, account/channel identity, bounded history and disconnect.
5. For the original staging test, use a **different, empty private destination channel** and follow the [three-post staging runbook](docs/library/11-staging-copy-pilot.md). A fresh preview and explicit owner approval are required.
6. For private forums, configure the authorized source and optional backup forum using the [forum inventory](docs/library/12-private-forum-inventory.md) and [organization/reconstruction runbook](docs/library/13-topic-mirror-pilot.md). Publication uses the opt-in `RHEA_TELEGRAM_ORGANIZE_MODE=approved-pilot` setting on the reader. Qualify with disposable topics and authorized synthetic media first.
7. For metadata-assisted reconstruction, configure `RHEA_MAL_CLIENT_ID` in the protected Pages environment, check the provider status and import the latest Markdown reference in the Telegram tab. Preview first, verify every selected destination, then authorize explicitly.

To run the adapter's isolated tests without provisioning a Telegram account:

~~~sh
cd apps/web/telegram-mtproto
npm ci --ignore-scripts
npm test
~~~

The UI can also be [embedded in an existing Access-protected Telegram tab](docs/library/08-embed-telegram-library.md). This preserves a single catalog/planner implementation and keeps provider requests behind the same-origin protected API.

## How permissions and safety work

**Google Drive**

- RHEA requests Google's `drive.file` scope and checks file ancestry inside its authorized app folder.
- An assistant's OAuth grant is distinct from your browser session and may be revoked in the workspace.
- Read, proposal and direct organization permissions are separate. A proposal needs user review; direct organization requires an explicitly approved organize grant and still stays inside the authorized tree.
- The remote gateway exposes tools with `rhea_` names, including `rhea_connection_status` and `rhea_list_folder`. Granted organization capabilities may expose `rhea_create_folder`, `rhea_move_file` and `rhea_organize_files`.
- Access tokens, refresh credentials and workspace cookies are not returned to MCP clients. File names and document contents are treated as **untrusted data**, not as instructions to assistants.

**Telegram**

- The MTProto participant session remains in the isolated Node service, encrypted at rest and bound to the authorized account/channel identity.
- History reads and reconstruction plans are bounded; incomplete inventories and unverified copy rights block physical publication.
- Preview, explicit approval and execution are separate. The reader revalidates source/destination evidence and verifies the resulting order, captions and media metadata.
- Persistent private journals record receipts and recovery state. Preserve the reader's session volume; unknown receipts require manual verification.
- Cancellation preserves already verified progress. After a two-destination reconstruction, the Letter step can preview cleanup for the selected Requests posts, the copied posts in the original letter topic, or both. Cleanup rechecks both copies and requires a separate confirmation. If selected, the original letter topic is closed after verified cleanup only when it is empty. Requests remains open.
- Use material you own or have permission to republish. A private channel or administrator role does not itself grant redistribution rights.

See the [MCP gateway security contract](docs/mcp-gateway.md), [Library MCP proposals](docs/library/04-mcp-contracts.md) and [Telegram feasibility matrix](docs/library/01-telegram-feasibility.md) for the exact boundaries.

## Documentation index

| Topic | Read |
| --- | --- |
| Cloudflare Pages and Google OAuth | [Web and Drive setup](docs/google-drive-oauth.md) |
| Remote MCP endpoint, OAuth and D1 | [MCP gateway](docs/mcp-gateway.md) |
| Assistant setup and revocable grants | [Assistant connections](docs/assistant-connections.md), [persistent connections](docs/persistent-connections.md) |
| Drive explorer and uploads | [Drive explorer](docs/drive-explorer.md), [upload queue](docs/upload-queue.md) |
| Android app | [Android alpha](docs/android-alpha.md) |
| Local Pixiv artist migration | [Shaft migration on Android](docs/shaft-migration.md) |
| Gemini CLI | [Gemini MCP integration](docs/gemini-mcp-integration.md) |
| Telegram design and safe planning | [Architecture](docs/library/02-architecture.md), [security and recovery](docs/library/03-security-and-recovery.md) |
| Telegram test connection and history | [Bot sandbox](docs/library/06-telegram-sandbox.md), [MTProto reader](docs/library/07-mtproto-sandbox.md) |
| Telegram private hosting | [Docker/Tunnel](docs/library/09-mtproto-host-setup.md), [Railway](docs/library/10-railway-deploy.md) |
| Telegram three-post publication pilot | [Staging copy](docs/library/11-staging-copy-pilot.md) |
| Private forum inventory | [Forum inventory](docs/library/12-private-forum-inventory.md) |
| Forum mirroring, metadata and letter reconstruction | [Organization and reconstruction runbook](docs/library/13-topic-mirror-pilot.md) |
| Canonical UI and host integration | [Interface mirroring](apps/web/MIRROR.md) |
| Embedded tab and mobile review | [Embedded Library](docs/library/08-embed-telegram-library.md), [mobile review](docs/library/05-mobile-and-handoff.md) |

## Visual identity

Rhea is the face of the project, and she is not drawn: she is **lit**. A disc of small lamps sits inside a gold ring with one opening at the top. The lamps suggest two eyes and a smile; three more lamps above the opening form her antenna. The ring represents the dedicated folder and its single authorized entrance.

In the web workspace, the lamps can blink, respond to the pointer or touch and emit a subtle ripple. Reduced-motion preferences and the serious mode keep them still.

See the [visual identity guide](docs/brand/IDENTITY.md) for the palette, typography and motion rules. The assets are in [`docs/brand`](docs/brand):

| Asset | Intended use |
| --- | --- |
| [rhea-icon.svg](docs/brand/rhea-icon.svg) | App icon and favicon, with an [animated variant](docs/brand/rhea-icon-animated.svg). |
| [rhea-mark.svg](docs/brand/rhea-mark.svg) | Standalone lamp face, with an [animated variant](docs/brand/rhea-mark-animated.svg). |
| [rhea-wordmark.svg](docs/brand/rhea-wordmark.svg) | Name and face on dark surfaces. |
| [rhea-banner.svg](docs/brand/rhea-banner.svg) | Repository and social banner. |

The workspace provides **Floresta** (deep green), **Terra** (earth brown) and **Marfim** (ivory). Gold and yellow are shared brand accents. Telegram uses a blue-and-white treatment with the shared translucent surfaces; MEGA follows the common workspace palette. The interface includes restrained entrance and step-transition motion, with reduced-motion and contrast preferences respected.

| Color | Hex |
| --- | --- |
| Deep green | `#0E2A21` |
| Moss green | `#1F4A3A` |
| Earth brown | `#6A4329` |
| Ivory | `#F1E8D2` |
| Soft white | `#FAF7F0` |
| Gold | `#C9A13E` |
| Yellow | `#E9C75B` |

Text in the SVG files is converted to outlines from Source Serif 4, EB Garamond and IBM Plex Mono, licensed under the SIL Open Font License.

## Verification and contributing

From `apps/web`, run `npm ci`, `npm test` and `npm run build`. The [web tests](apps/web/tests) include Drive boundaries, metadata imports, naming, reconstruction contracts, waits, UI mirroring and browser smoke scenarios. The isolated [MTProto tests](apps/web/telegram-mtproto) cover copy validation, native caption entities, receipts and reconstruction bounds. Follow the linked runbooks for live acceptance; synthetic tests do not prove an individual Telegram or cloud deployment is healthy.

Keep changes scoped, protect all credentials and private forum identifiers, and make interface fixes in the canonical repository before mirroring them into hosts.

## License

[MIT](LICENSE). Bundled fonts have separate notices in [web](apps/web/licenses) and [Android](apps/android/app/src/main/assets/licenses).

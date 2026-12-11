# RHEA interface mirror

RHEA is the only place where the interface is edited: the Drive, MEGA and Telegram pages
(`src/pages/rhea/`), their modules and styles (`src/rhea/`), the appearance script
(`public/rhea-ui/`) and the browser smokes that cover them. Other hosts — the Private today,
a portfolio subdomain later — serve an exact copy.

## What a host owns

`ui-mirror.json` lists the files that are never copied:

- `src/rhea/host.mjs` — the API prefix (`/api/rhea`, `/api/relay`, ...), the request header
  prefix, the browser storage prefix and the words shown in the pages (name, context line,
  home link, title suffix). Every mirrored module and page reads these values from here.
- `src/rhea/host-site.ts` — `rheaPages`, read by the pages at build time: a host with several
  builds (the Private also builds share.horologiarius.com) turns the RHEA pages off there.
- Server modules (`access-gate.mjs`, `deployment.mjs`, `drive-files.mjs`, `mcp/`): each host
  keeps its own authentication, bindings and Drive root.
- The Drive catalog uses `@mediapipe/tasks-vision@0.10.32` and `onnxruntime-web@1.23.2` at build time. Install them in the
  host before updating the interface. To enable the catalog, the host provides the `image-catalog-*` routes under its
  API prefix and returns `imageCatalog: true` from `status` for the configured owner only. The backend modules
  `image-catalog-drive.mjs` and `character-reference.mjs` are host-owned. See
  [the catalog setup](../../docs/drive-explorer.md#catálogo-do-drive).

- Directory upload uses the protected `POST /<host API prefix>/folder` route with the pinned account header and an optional `uploadId` UUID. Before mirroring, update the host's folder handler and Drive service to verify the folder and recognize the same upload ID on retries. A different upload ID must still receive a name conflict.

- The **Meu Drive** browser uses protected `mobile-drive`, `mobile-drive-connect`, `mobile-drive-callback`,
  `mobile-drive-disconnect`, `mobile-drive-rename`, and `mobile-drive-move` actions under the host API prefix.
  Keep this optional owner session separate from the workspace upload session and MCP grants. Use the full
  OAuth scope only for the owner's explicit, browser-initiated consent. The UI surfaces a configuration
  error when the host cannot provide this session. For Private, register
  `https://private.horologiarius.com/api/relay/mobile-drive-callback` on a separate Google OAuth client.
  Set `RHEA_FULL_DRIVE=true`, `RHEA_FULL_DRIVE_OWNER_SUB`, `RHEA_FULL_DRIVE_CLIENT_ID` and the secret
  `RHEA_FULL_DRIVE_CLIENT_SECRET` on Private only. The Private session expires within an hour.
  Keep the PIXIV image catalog collection configured separately with access to that specific folder.
  See the [Private setup guide](../../docs/private-full-drive.md) for the OAuth and production settings.

- The Telegram reconstruction panel uses `three@0.185.0` at build time. Install it in the host before mirroring.

- Íris uses `fflate@0.8.2` and requires a protected `POST /<host API prefix>/iris` route calling the mirrored `irisRequest` with the verified Access subject, host cookie key, and optional `RHEA_IRIS_GALLERIES`.
  For general web discovery, run the handler with public-only global fetch routing
  (`global_fetch_strictly_public`) and no private network egress. Pass the optional
  `RHEA_IRIS_PROTECTED_DOMAINS` list as `protectedDomains` if the host has other sensitive
  domains or zones. The crawler requires public DNS, follows publication links within the
  source site and validates each download destination again, including CDN redirects.
  It reads public HTML and linked media without executing site scripts. The filters and ZIP paths use declared ratings,
  AI labels and artist credits. The browser's download history is local to the device. For authenticated Danbooru
  searches, pass `danbooruRead: env.RHEA_IRIS_DANBOORU_READ`. Set this Pages secret to JSON with
  `sub` (the verified owner's Cloudflare Access subject), `username`, and `apiKey`. Use a dedicated Danbooru
  key with read permissions. Set the public numeric Danbooru ID of the same account in the Pages variable
  `RHEA_IRIS_DANBOORU_USER_ID` and pass it as `danbooruUserId`. This lets the client identify itself in
  the `User-Agent` as requested by the [Danbooru API documentation](https://danbooru.donmai.us/wiki_pages/help:api).
  The handler sends the ID and HTTP Basic authentication only on Danbooru JSON search requests for that subject.
  To enable the optional Danbooru
  favorite checkbox, pass `danbooruFavorites: env.RHEA_IRIS_DANBOORU_FAVORITES` as a host secret containing JSON with
  `sub` (the verified owner subject), `username`, and `apiKey` (a Danbooru key permitted to create favorites). Favoriting
  in Danbooru can also upvote a post. Pixiv reads public artwork data and uses the local history for favorites.
- Íris names unnamed images by sending the image URL to IQDB (no key) and, when the host passes `sauceKey`
  from the `RHEA_SAUCENAO_KEY` secret, to SauceNAO. A match leads to the Danbooru post, whose character and
  copyright tags give the name. The browser uploads a small JPEG thumbnail (IQDB refuses
  originals above 8 MB) and each image shows why nothing was found when it stays unnamed.
- When the indexes find nothing, Íris compares the image with the owner's Drive folder named `Shaft`, read through the
  full-Drive session (`mobile-drive`, `mobile-drive-image`, `mobile-drive-pixiv`). The index lives in the browser's
  IndexedDB: labels from descriptive file names, embedded XMP/PNG title and keywords, and Pixiv tags (the `tags` field
  of the `mobile-drive-pixiv` answer), plus a MobileNet embedding, a colour profile and a fingerprint per image. The page
  needs `connect-src` for the pinned MediaPipe model.
  Reading is incremental: a saved checkpoint resumes a reading cut short by closing the page, later checks ask
  `mobile-drive` for items modified since the last check (`since`, RFC 3339), and the whole folder is listed again
  weekly to catch moves and deletions. A Web Lock keeps one reading per browser. Hosts pass `since` to `children`. Pass `sauceKey: env.RHEA_SAUCENAO_KEY` in the host's `iris` route.


## Mirroring

From `apps/web` in a clean RHEA checkout:

```sh
node scripts/mirror-ui.mjs ../../../horologiarius/vault
```

The script copies every mirrored file, deletes files it mirrored before that RHEA no longer
has, and writes into the host:

- `rhea-mirror.json` — the RHEA commit and the SHA-256 of every mirrored file;
- `scripts/verify-rhea-mirror.mjs` — run by the host's CI. It fails when a mirrored file was
  edited in the host, is missing, or when an unknown file appears in a mirrored folder.

Before opening the host's pull request, audit the stamp from RHEA:

```sh
node scripts/audit-host-mirror.mjs ../../../horologiarius/vault
```

The host verifier only compares the host with its own stamp, so a stamp assembled by hand or merged from pull
request branches passes it. The audit reads the commit named in the stamp from the RHEA history and reports files
that were never mirrored, files that do not exist at that commit and files of another version.

Open the host's pull request with the mirrored files only. A fix needed in the host is made
in RHEA first and mirrored again.

## A new host

1. Copy `src/rhea/host.mjs` and `src/rhea/host-site.ts` from RHEA into the host and adjust them.
2. Provide the server side under the chosen API prefix (Pages Functions or a proxy to RHEA).
3. Run the mirror, add `node scripts/verify-rhea-mirror.mjs` to the host's checks and run the
   mirrored smokes there: they read the API prefix, headers and title from `host.mjs`.

## Foundation III-G published collection

The Acervo route, published collection components and Operations Center status block mirror from RHEA.
The protected `published-collection` Pages function and its isolated service binding are host-owned.
A host without the isolated read capability retains its current catalog. The synthetic loopback adapter
is a local test tool and is outside the mirror. See [the contract and rollout gates](../../docs/foundation-iii-g.md).

Private owns `src/rhea/host.mjs` and uses `/api/relay`. Leave its `publishedCollectionRoute` unset until its relay guard, service binding, owner mapping and membership verifier are independently accepted. A generic 404 or JSON error cannot authorize a fallback. The synthetic service and migrations do not mirror with the UI.

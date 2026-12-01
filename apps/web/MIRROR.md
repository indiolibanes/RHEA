# RHEA interface mirror

RHEA is the only place where the interface is edited: the Drive, Íris and Telegram pages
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

- The Telegram reconstruction panel uses `three@0.185.0` at build time. Install it in the host before mirroring.

- Íris uses `fflate@0.8.2` in the browser. Add it to the host dependencies and expose a protected
  `POST /<host API prefix>/iris` Pages Function that calls the mirrored `irisRequest` from
  `src/rhea/iris/server.mjs` with the verified Access subject, the host cookie key and optional
  `RHEA_IRIS_GALLERIES` configuration. Keep the route behind the same Access and origin checks.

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

Open the host's pull request with the mirrored files only. A fix needed in the host is made
in RHEA first and mirrored again.

## A new host

1. Copy `src/rhea/host.mjs` and `src/rhea/host-site.ts` from RHEA into the host and adjust them.
2. Provide the server side under the chosen API prefix (Pages Functions or a proxy to RHEA).
3. Run the mirror, add `node scripts/verify-rhea-mirror.mjs` to the host's checks and run the
   mirrored smokes there: they read the API prefix, headers and title from `host.mjs`.

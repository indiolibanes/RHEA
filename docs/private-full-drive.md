# Enable full Google Drive access in Private

The **Google Drive → Meu Drive** browser can open existing folders outside
Horologiarius RHEA. Use it to search for PIXIV or Shaft, open the folder, and
rename or move individual Drive items. The browser uses the owner's Google
consent and the existing Cloudflare Access web session. Google still enforces
the owner's permissions on each item.

## Google Cloud

1. Open an owner-controlled Google Cloud project, enable the Google Drive API,
   and configure the consent screen for the account that will use Private.
2. Create a separate **Web application** OAuth client for full Drive access.
   Add the exact authorized redirect URI
   `https://private.horologiarius.com/api/relay/mobile-drive-callback`.
   The required scope is `https://www.googleapis.com/auth/drive`.

## Cloudflare Pages

1. Deploy the mirrored interface and its protected `/api/relay/mobile-drive*`
   handlers to the production branch of `horologiarius-private`.
2. Configure the production environment with `RHEA_FULL_DRIVE=true`,
   `RHEA_FULL_DRIVE_OWNER_SUB` set to the owner's verified Access subject,
   `RHEA_FULL_DRIVE_CLIENT_ID` set to the new client ID, and
   `RHEA_FULL_DRIVE_CLIENT_SECRET` stored as a secret. Deploy with those settings.
3. Sign in to Private and open **Google Drive → Meu Drive → Autorizar acesso ao
   Drive completo**. Approve Google consent in the browser. Confirm you can see
   an existing folder outside Horologiarius RHEA, then verify a rename and move
   using a disposable copy within PIXIV or Shaft.

## Image review and Android

Private's image recognition and review panel uses its own catalog collection
configuration. To run image review on PIXIV, configure the collection with the
PIXIV folder ID and grant its catalog identity access to that folder. See the
[Drive catalog setup](drive-explorer.md).

The [Android organizer](android-full-drive.md) has separate requirements. Its
native workspace session uses Cloudflare Managed OAuth and the
`/api/rhea/mobile-drive*` contract, including the batch organizer endpoint.
The Private web browser uses the `/api/relay` contract and a browser session.

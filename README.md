# Cricut SDK and CLI

An unofficial TypeScript SDK and `cricut` command for Design Space cloud canvases,
uploaded Print Then Cut images and native Protobuf files. It does not drive a cutter
or select blade, material, pressure, mirroring or mat settings.

```text
cricut CLI ──┐
             ├── CricutCloudClient ── Cricut cloud API
TypeScript ──┘           │
                        └── native Protobuf encode/decode
```

## Install from this repository

Requires Node 22 or later.

```sh
npm ci
npm test
npm pack
npm install --global ./kamils-jamco-cricut-sdk-0.2.0.tgz
rm ./kamils-jamco-cricut-sdk-0.2.0.tgz
cricut --help
```

The installed CLI has its own dependencies and remains usable when this checkout's
`node_modules` is removed. To consume the SDK, install the same tarball in your
application without `--global`.

## Sign in

```sh
cricut auth login
cricut auth status --output json
```

Login uses an installed Google Chrome and Cricut's official sign-in page. Complete
any MFA or verification in the browser. Optionally put `CRICUT_EMAIL` and
`CRICUT_PASSWORD` in a local `.env` to fill those fields automatically. Passwords
are never command-line arguments or printed results. Do not commit `.env`.

The CLI saves the returned access token in `.cricut-session.json` in the current
directory with mode 0600 on POSIX systems. Keep that file private and Git-ignored.
The temporary browser profile is deleted when login finishes. There is no silent
refresh or account switching. Run login again after the token expires.

Authentication precedence:

1. `CRICUT_ACCESS_TOKEN`
2. `.cricut-session.json` in the current directory
3. A copied Design Space desktop session, defaulting to
   `~/.cricut-design-space/UserData`. Set `CRICUT_USER_DATA` for another location.

An explicit environment token overrides a newly saved session. `auth status`
reports local token presence and expiry, not server acceptance. The API validates
the token when a cloud command runs. The desktop reader leaves the live database
untouched and removes its temporary copy afterward.

The CLI loads `.env` from its working directory. SDK consumers load environment
variables themselves or pass `getAuth` explicitly.

## CLI

Use `--output json` for machine-readable results. File downloads use
`--destination`, and refuse to overwrite an existing file.

```sh
cricut canvases list --output json
cricut canvases list --start NEXT_CURSOR --output json
cricut canvases get CANVAS_UUID --destination source.pb
cricut native decode source.pb --destination source.json
cricut native encode source.json rebuilt.pb
cricut canvases verify CANVAS_UUID rebuilt.pb --output json

cricut canvases create rebuilt.pb --output json
cricut canvases update CANVAS_UUID rebuilt.pb
cricut canvases preview CANVAS_UUID preview.png
cricut canvases delete CANVAS_UUID

cricut images upload artwork.png --name 'Artwork' --output json
cricut images get --id=-123 --uuid IMAGE_UUID --destination image.pb
cricut images delete --id=-123 --uuid IMAGE_UUID

cricut projects identify LEGACY_NUMERIC_CANVAS_ID --output json
cricut projects get PROJECT_ID --output json
cricut projects link PROJECT_ID --output json
cricut projects delete PROJECT_ID
cricut api map --output json
cricut api schema CanvasBody --output json
```

`canvases list` returns one page and `nextStart`. Continue until `nextStart` is null
or absent. Negative uploaded image IDs are valid. Canvas UUIDs, legacy numeric
canvas IDs and project IDs are different identifiers.

Create writes a new cloud canvas. Update replaces only the specified canvas.
`canvases delete` removes canvas data but can leave the project card in My Stuff.
Use `projects delete` with the project ID to remove that record, as Design Space
does. Image deletion removes the library entry and then requests native-file
deletion. Cricut can continue serving cached image bytes after deletion. The SDK cannot
promise physical erasure from Cricut's servers. Existing projects can still refer
to a removed image, so delete only uploads you intend to remove.

## TypeScript SDK

```ts
import { CricutCloudClient, createCricutSDK, tokenAuth } from '@kamils-jamco/cricut-sdk'

const client = new CricutCloudClient({
  getAuth: () => tokenAuth(process.env.CRICUT_ACCESS_TOKEN!),
  timeoutMs: 30_000,
})
const page = await client.listCanvases()
const canvas = await client.getCanvas(page.canvases[0].canvasId)
const originalBytes = await client.getCanvasBytes(page.canvases[0].canvasId)

// The typed command-shaped SDK uses the same handlers as the CLI.
const sdk = createCricutSDK({ getAuth: client.getAuth })
const link = await sdk.projects.link({ id: 'PROJECT_ID' })
```

`createCricutSDK` is typed, including required parameters and command results.
`CricutCloudClient` exposes direct methods for cloud operations. Native helpers
are exported from the package root and `@kamils-jamco/cricut-sdk/native`.

```ts
import { readFile } from 'node:fs/promises'
import { createCanvas, placeImage } from '@kamils-jamco/cricut-sdk/native'

const upload = await client.uploadImage(
  new Blob([await readFile('artwork.png')], { type: 'image/png' }), 'Artwork',
)
const auth = await client.getAuth()
const image = await client.getImage(upload.image_id, upload.image_uuid)
const graphic = placeImage(image, {
  name: 'Card', width: 2.5, height: 2.5, x: 1, y: 1,
}, auth.userUuid!)
const saved = await client.createCanvas(createCanvas('Cards', [graphic]))
```

Placement dimensions and positions are inches. Native transform translations are
points at 72 per inch. Width and height scale Cricut's native cut bounds. Positions
translate the native origin, so transparent margins can offset visible artwork
from that origin. Source PNG pixels are not cropped or rewritten. `placeImage` accepts one untransformed uploaded raster layer,
assigns fresh graphic identities and preserves its source bytes. It rejects
nonfinite dimensions and existing transforms instead of silently changing artwork.
Use the native graphic model directly for already transformed or multilayer work.

PNG uploads use Cricut's default alpha tracing for sticker outlines, disconnected
shapes and transparent holes. An opaque white center prints white and does not
become a cutout. The print-only upload option produces rectangular cut paths and
is deliberately not used. Corrupt PNGs, invalid checksums, missing pixel data,
fully transparent uploads and images above 64 million pixels are rejected before
upload. Tracing is approximate, so inspect small details and faint alpha in
Design Space before cutting.

For a sheet whose relative positions must stay together, attach its graphics:

```ts
import { graphicGroup } from '@kamils-jamco/cricut-sdk/native'

const sheet = graphicGroup('Stickers', [graphic])
delete sheet.GraphicContainer!.GraphicGroup
sheet.GraphicContainer!.AttachedGraphic = {}
const stickers = await client.createCanvas(createCanvas('Sticker sheet', [sheet]))
```

A regular group does not preserve positions during mat preparation. Attachment
does not flatten the artwork or remove the individual cut paths.

Print Then Cut uploads do not add Cricut's Create Sticker border, kiss-cut or
die-cut settings. Configure those in Design Space when needed. Existing native
`StickerizedGraphic` settings and their cached cut layers survive canvas round
trips. Bitmap offsets and any explicit bitmap-size mapping are preserved during
placement; absent mappings stay absent, matching saved Design Space projects.

## Native file integrity

The bundled schema comes from Design Space 9.83.76. Cloud operations and the path
helper were exercised against 10.16.114. Newer fields survive JSON round trips as
`$unknowns`, an array of base64-encoded wire fields using protobufjs's existing
field name. Keep these values when editing native JSON.

Known bytes fields use base64 strings. 64-bit integer fields use decimal strings
to avoid JavaScript precision loss. Enum names and numeric enum values are
accepted. Misspelled fields, invalid enum names, invalid base64, out-of-range
integers, nonfinite coordinates and duplicate graphic identities are rejected.
Unknown fields with historical wire types are retained.

JSON re-encoding preserves decoded values and unknown wire fields, but does not
promise identical field order or byte representation. Use `getCanvasBytes` or a
binary CLI download when you need the untouched original. `verifyCanvas` compares
all decoded native fields, including unknown data. It does not prove a correct
print, material cut, licensing entitlement or physical machine behavior.

## Native cut paths

Path encryption and decoding require Cricut's installed `CricutPathOperation`
executable. On macOS the SDK checks the standard Design Space application path.
Set `CRICUT_PATH_OPERATION` to its actual executable path elsewhere. The executable
is supplied by Cricut and is not bundled in this package.

```sh
cricut paths encrypt authored-paths.json --destination encrypted.json
cricut paths parse encrypted.json --destination decoded.json
```

Each input is a JSON array of authored path strings. The helper performs no artwork
generation or automatic welding. The SDK checks framed responses and preserves
input order. These commands do not start a physical cut.

## Errors and testing

Cloud requests have a 30-second default deadline, including response consumption.
They reject redirects and restrict credentials to `https://apis.cricut.com`.
`CricutHttpError` exposes `status`, `method`, `path` and the original `retryAfter`
header without printing response bodies or tokens. There are no automatic write
retries, since an interrupted create may already have reached the server.
Reconcile the saved-project list before trying an uncertain create again.

```sh
npm run check
npm test
```

Tests cover native data preservation, malformed inputs, transforms, session
selection, credential isolation, HTTP failures, cancellation, file protection,
CLI JSON output and TypeScript consumers. They do not require an account.
The live audit downloaded 110 owned canvases and preserved 1,126 unknown fields,
inspected downloaded previews, and exercised upload, create, read, update, verify,
preview and deletion using disposable data. Live artifacts are not test fixtures
and are purged after inspection.

Sticker verification also decoded actual cloud cut paths for a transparent ring,
an opaque-center circle and separated shapes with a hole: 2, 1 and 4 contours,
respectively. Rasterized path overlap with source alpha exceeded 98.5% for each
fixture, and cut bounds were within one source pixel of the alpha bounds. The
attached sheet loaded in Design Space 10.16.114 and reached A4 Print Then Cut
preparation and print setup. No physical Cricut was connected, so sensor alignment,
cut pressure, kiss-cut depth and backing integrity remain hardware checks.

A separate comparison read 23 saved projects, including 20 with Print Then Cut
artwork (825 source layers). All decoded native fields survived round trips,
including Create Sticker borders, cut modes and cached paths. Two reference
images with differing print/cut bounds and bitmap offsets were compared with SDK
placement: decoded cut paths, bitmap metadata and physical scale matched.

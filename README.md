# Cricut SDK and CLI

An unofficial TypeScript SDK and `cricut` command for Design Space cloud canvases,
uploaded Print Then Cut images and native Protobuf files.

The supported workflow is **agent prepares the project, phone prints and cuts**.
The agent uses the CLI/SDK to build StickerPix Print + Cut sheets, optimize
placement, check artwork and cut outlines, and save verified cloud projects.
You open the saved project in the Cricut app on your phone, connect to the machine,
and print and cut. Agent work requires no computer use or connected Cricut.

```text
Agent → CLI/SDK → build → check/proof → save and verify
                                              ↓
                                       Cricut cloud project
                                              ↓
                                  Phone app → machine → print/cut
```

Direct device control is outside this SDK's scope. Machine connection, media
selection and print/cut execution belong to the phone app.

## Install from this repository

Requires Node 22.13 or later.

The Rust renderer is compiled to a checked-in WebAssembly module, so normal
builds need no Rust toolchain. After changing `native/renderer`, install Rust
1.96.1 with the `wasm32-unknown-unknown` target and run `npm run build:renderer`.
The build uses the pinned Binaryen optimizer. Each render owns fresh linear
memory. Workers share compiled instructions only, never artwork or results.
The deployed Node 26 service enables WASM compilation hints. Hints embedded in
the renderer start background optimization during service initialization, avoiding
that work during the first preview. Other WASM modules keep their default
compilation behavior. Engines without this feature ignore the hints.
The Rust sources include the tiny-skia BSD notices and the MPL-2.0 notice for
the compatible curve-bounds calculation. They are included in the package.

```sh
npm ci
npm test
npm pack
npm install --global ./kamils-jamco-cricut-sdk-0.4.0.tgz
rm ./kamils-jamco-cricut-sdk-0.4.0.tgz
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

`cricut auth login --file private-session.json` imports a private JSON session with
`accessToken` and, when available, `refreshToken` and `clientId`. Without a file,
login imports `CRICUT_ACCESS_TOKEN` or an existing desktop session. It never opens
or automates a browser. Do not put tokens in command arguments or commit session
files. A new account still needs a valid Cricut-issued session to import.

The CLI stores the session in `.cricut-session.json` with mode 0600. Expiring saved
sessions refresh through Cricut's OAuth endpoint when a refresh token exists.
Concurrent calls in one process share the exchange. Otherwise, an expired saved
session can recover a fresh desktop session for the **same account only**.
Credentials are never silently switched to another account.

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

## StickerPix Print + Cut

Generic Maker/Explore Print Then Cut projects are not StickerPix projects.
StickerPix stickers need intent `F459`, a native artboard and individual kiss-cut
stickers. Its **4 × 7 sticker media** uses a **3.7795 × 6.6929-inch artboard**.
An A4 attached sheet is incompatible. StickerPix Print is a different machine.

### From a source image to saved projects

```text
Source PNG → extract → numbered crop review
                         ↓
                    prepare → uploaded artwork → contour nesting → verified proofs
                                                                      ↓
                                                               approve + save
                                                                      ↓
                                                          verified project links
```

```sh
# Offline extraction. No manual crop coordinates.
cricut stickers extract artwork.png stickers --name "Food Court" --max-size 1.2 --output json
# Inspect stickers/review-1.png and the warnings. Edit names or individual
# quantities in stickers/manifest.json. Quantity 0 excludes a preserved crop.
cricut stickers prepare stickers/manifest.json --output json
# Inspect all returned sheet previews, then explicitly approve that preparation.
cricut stickers save stickers/manifest.json --approve DIGEST_FROM_PREPARE --output json
```

`prepare artwork.png stickers --name "Food Court" --max-size 1.2 --quantity 2`
combines extraction and preparation. It uploads missing crops but does **not**
save projects. `max-size` means the largest **outer cut side**, including the
0.08-inch border on each side. The default is 1.2 inches and one copy per design.
Quarter-turns are allowed unless `--keep-upright` is supplied. Each prepared sheet
is a separate project. Saved results include verified canvas IDs and opening links.

Extraction uses eight-connected components, conservative detached-detail grouping
and narrow-join warnings. It preserves faint alpha, small isolated marks and
enclosed white regions. It accepts transparent PNGs or opaque images with a
uniform edge background. Only edge-connected background is removed. White artwork
connected to an identical white background cannot be recovered automatically.
Touching designs are flagged where detected, not split speculatively. The numbered
review is required because these geometric heuristics cannot infer artistic intent.
Complex opaque backgrounds need separate image preparation first. Extraction
produces RGBA8 crops. It rejects 16-bit sources rather than silently reducing color
and faint alpha precision. Color interpretation metadata is retained. Grayscale ICC
profiles require explicit conversion to an RGB profile before extraction. Convert a
copy explicitly when those tradeoffs are intended.

The manifest keeps source and crop hashes, dimensions, warnings, upload receipts,
proofs and saved-project receipts. Preparation runs at most four uploads at once,
records completed uploads immediately, and drains active requests after an error.
Nesting downloads each exact bitmap reference once across the sheets and uses the
actual uploaded print artwork and decoded cut paths. Extraction and nesting use
fresh workers. Pixel analysis uses typed arrays and direct loops, with no added
algorithm dependencies. Detached details use an exact spatial index to avoid scanning
every design. Existing PNG codecs and the Rust/WASM renderer are reused.

Preparation fingerprints the exact PNG bytes and decoded source and cached contours
used for each proof. The approval digest includes these fingerprints. Before creating
any project, save reloads artwork for every sheet and compares it with the approved
preparation. Changed or missing artwork blocks the batch before any new project is
created. These checks cannot prevent cloud artwork changing after the reads.

Repeat `prepare MANIFEST` or `save MANIFEST --approve DIGEST` to resume. Edited
quantities, sizes or names require preparation and another preview approval.
Changed crop/source/proof bytes fail validation. Re-extract into a new directory
when changing the artwork or revising an already saved preparation. A workflow
is bound to its original Cricut account, checked again on each authenticated request.
An unchanged prepare checks current cloud artwork and reuses matching proofs. If
cloud artwork changed, an unsaved preparation gets new previews and a new approval.
Saved or unresolved preparations must be retained for reconciliation. Older
preparations without artwork fingerprints need fresh preparation and approval. If
those already contain saved or unresolved receipts, retain them and use a new
extraction directory for further work.

Requests are marked in progress after local validation and authentication, directly
before dispatch. Durably recorded receipts are reused on retry. A lost upload/create
response or a failure to persist its receipt can leave an **unknown outcome**, because
Cricut provides no idempotency key. Reconcile the image library or My Stuff before
retrying. Enter the confirmed `imageId`/`imageUuid` on that image or
`saved: { "canvasId": "..." }` on that prepared sheet. Save verifies the canvas and
resolves its legacy ID and opening link independently from the account listing.
Do not clear an in-flight marker merely to retry a request that might have succeeded.
If a process crashes, remove `manifest.json.lock` only after confirming that its
command is no longer running. Cleanup and receipt persistence use the filesystem
adapter's optional `finalize` callback when available. The bundled Node and Safe Bash
adapters provide it, retaining filesystem permissions and budgets. Custom adapters
without this capability use ordinary methods, which may reject after cancellation.
The CLI checks files before saving but cannot provide
transactions against unrelated programs editing them simultaneously.

The typed SDK exposes the same `sdk.stickers.extract`, `prepare` and `save`
commands through `createCricutSDK`, including virtual filesystem adapters.

### Build from existing uploads

```text
PNG → images upload → uploaded image IDs
                            ↓
                   stickers build manifest.json sheets
                            ↓
              sheet-1.pb, sheet-2.pb, …
                            ↓
                  stickers check / canvases create
```

Use a manifest containing existing image uploads and artwork sizes in inches:

```json
{
  "name": "Animal stickers",
  "images": [
    { "name": "Fox", "imageId": -123, "imageUuid": "UPLOAD_UUID", "width": 1.4, "height": 1.54 }
  ]
}
```

```sh
cricut stickers requirements --output json
cricut stickers build manifest.json sheets --output json
cricut stickers check sheets/sheet-1.pb --output json
cricut canvases create sheets/sheet-1.pb --output json
# Replace an existing sheet instead of creating a duplicate:
cricut canvases update CANVAS_UUID sheets/sheet-1.pb --expected original.pb
```

`build` reads uploads from Cricut and writes a new local directory. It neither
uploads new artwork nor saves cloud projects. Create/update each resulting sheet
explicitly. Each sheet is a separate project because the tested StickerPix flow
uses one artboard. All artwork remains individually editable.

`createStickerPixSheets(name, items, userUuid)` exposes the same builder to SDK
consumers. Each item is `{ name, image, width, height }`, where `image` is the result
of `client.getImage()`. `validateStickerPix(canvas)` returns errors, resolution
warnings and outer cut bounds. The CLI `check` exits unsuccessfully on errors.
The validator supports the SDK's raster-sheet structure and rejects unsupported
transforms instead of claiming arbitrary native projects are safe.

The builder adds a 0.08-inch (2.03 mm) white border on each side. Thus a 1.54-inch
image becomes a 1.70-inch sticker. It keeps another 0.08 inches between outer cut
bounds and inside the artboard edge. Those gap/inset values are conservative SDK
choices. Design Space warns about overlapping stickers, borders below 2 mm,
objects smaller than 0.2 inches, and images below 200 DPI. The builder rejects
undersized artwork and reports low/unknown resolution. It never shrinks images.
The packer tries 68 deterministic combinations of item order, fit heuristic and
quarter-turns, retaining the fewest sheets, then
the most compact occupied height. Larger sets become multiple sheets. Packing
uses bounding rectangles. For irregular silhouettes, use the contour nesting step
below. Both searches are bounded heuristics, not a guarantee of the mathematical optimum.

For placement alone, `layoutStickerPix([{ width, height }, ...])` or
`cricut stickers layout sizes.json` accepts **outer cut dimensions**, including
any border, and returns sheets with input indices and coordinates in inches.
Each placement includes `rotation` (0 or 90 degrees clockwise). Its `width` and
`height` describe the rotated outer bounds. It is deterministic and runs offline.
It never prints.

Each layout item can set `keepUpright: true` to forbid quarter-turns. A fixed
placement uses `locked: { sheet: 0, x: 0.08, y: 0.08, rotation: 0 }`, with zero-based
sheet numbers and outer cut coordinates in inches. These fields also work in
build manifests. Fixed positions are retained as native user locks, and conflicts
fail before output. Contour nesting rejects locked sheets rather than moving them.

### Contour nesting

`cricut stickers nest nest.json nested-sheets` reads existing native sheets and
packs their cut silhouettes without changing sticker sizes, print artwork, IDs or
caches. It writes new `.pb` sheets and 300 DPI proof PNGs. It does not save cloud
projects or print. Paths in the manifest are relative to that manifest:

```json
{ "sheets": ["sheets/sheet-1.pb", "sheets/sheet-2.pb"], "keepUpright": true }
```

The search tries four deterministic orders on a conservative 25 DPI occupancy
grid, then checks candidate cut clearances at 300 DPI. It never increases sheet
count. When the original satisfies the rotation constraint, a candidate must also
reduce sheet count or occupied height. Failed candidates are discarded, and the
verified original remains the fallback. `keepUpright` forbids quarter-turns for
every sticker. If that constraint cannot fit within the original sheet count, the
command fails without writing files.

```ts
import { nestStickerPixSheets } from '@kamils-jamco/cricut-sdk'

const artwork = (await Promise.all(canvases.map(c => client.getStickerPixArtwork(c)))).flat()
const packed = nestStickerPixSheets(canvases, artwork, true)
// packed.canvases, packed.previews, packed.reports, packed.beforeSheets, packed.afterSheets
```

`validateStickerPix` is the offline structural and bounding-box check. Its
`geometryOk` excludes spacing, and `overlappingBounds` identifies pairs that need
contour verification. Neither field alone proves a sheet safe. `client.checkStickerPix`,
CLI `stickers check`, and StickerPix cloud saves verify actual contours when
bounding boxes overlap. This requires network reads and the portable path codec.
Use `preview` to check artwork and caches on every sheet, including rectangle layouts.
Do image replacements before nesting: `replace` requires nonoverlapping outer
bounds and deliberately refuses nested sheets it cannot verify from geometry alone.

The native border cache may be regenerated by Cricut when Design Space opens a
sheet. `canvases verify` compares exact native data and can report a difference
after that regeneration. Do not discard differences in original artwork to hide
this effect. A successful format check is not physical machine calibration.

### Replace and verify stickers without app automation

```sh
# check reports graphicId for each sticker
cricut stickers check sheet.pb --output json
cricut images upload replacement.png --name 'New sticker' --output json
cricut stickers replace sheet.pb revised.pb --graphic-id STICKER_GRAPHIC_UUID \
  --image-id=-123 --image-uuid UPLOAD_UUID --name 'New sticker' --max-size 1.2
cricut stickers preview revised.pb proof.png --output json
cricut canvases update CANVAS_UUID revised.pb --expected sheet.pb
cricut canvases verify CANVAS_UUID revised.pb --output json
```

`replace` keeps the selected sticker's outer top-left position and rotation,
preserves the new image's proportions, and makes its largest **outer** side
exactly `max-size` inches, including the existing border. It clears the old
print/border cache and gives the replacement fresh graphic IDs. Other stickers
stay unchanged. An overlap or unsafe size fails without saving a file. Both
`replace` and `preview` refuse to overwrite existing output.

`preview` reads Cricut's actual print PNGs and decodes the native cut paths with
an in-process codec that runs on Linux, macOS and Windows. It does not launch
Design Space. Path decoding needs the authenticated account's settings. The
magenta cut guide is only in the proof, never in uploaded print artwork. Stored
border contours are displayed when present. Otherwise the border is derived
from the source contour and declared width, which the report identifies.

The proof checks actual PNG dimensions against metadata, artwork alpha against the native path, connected outer borders,
cached print artwork, and any saved border outlines. It requires at least 97%
pixel intersection-over-union for source artwork and 98% for cached borders.
These tolerances allow tracing and rasterization differences. Unsupported bitmap
adjustments, hidden contours and cache transforms fail explicitly. Every source contour must close explicitly. Each cached kiss-cut border must have
exactly one closed contour, no holes and no disconnected pieces. Nested layouts reserve
both the generated border and accepted cached border when those differ within tolerance. Native solid fills,
artwork strokes, conflicting artboard intents and duplicate graphic IDs are rejected.
Every sticker must form one connected outer piece. A magenta edge shows the cut boundary in the
300 DPI PNG. **This is a layout proof, not calibrated printer artwork or a device
job.** Its result includes `deviceJob: false` and `physicalCutVerified: false`.
Full vector bounds are checked before raster clipping, allowing the two-source-pixel
origin offset observed in Cricut uploads and one proof pixel for cached borders.

```ts
import { replaceStickerPixImage, renderStickerPix } from '@kamils-jamco/cricut-sdk'

const revised = replaceStickerPixImage(canvas, graphicId, {
  name: 'New sticker', image: await client.getImage(imageId, imageUuid), maxSize: 1.2,
}, userUuid)
const { png, report } = await client.previewStickerPix(revised)
// Pure offline rendering is also available when assets are already loaded:
// renderStickerPix(canvas, [{ graphicId, png, cutPath, cachedBorderPath, cachedPrintPath }, ...])
```

`client.getImageFill(imageId, imageUuid, fileName)` downloads the PNG referenced
by a native image. The CDN request never carries the account token. The
command-shaped SDK exposes `sdk.stickers.replace()` and `sdk.stickers.preview()`.

### Phone handoff

1. The agent builds the sheet and checks its actual artwork, outlines, dimensions
   and spacing with `stickers preview`.
2. The agent saves the native sheet with `canvases create` or a guarded
   `canvases update`, then confirms it with `canvases verify`.
3. You open the saved project in the Cricut app on your phone using the same
   Cricut account, connect to your StickerPix Print + Cut machine, and print/cut.

The handoff is the saved native cloud project. The preview PNG is a layout proof.
`projects link PROJECT_ID` supplies a project link when the project ID is known.
Canvas UUIDs and project IDs are different identifiers.

No machine needs to be connected to the agent's computer. SDK preparation and
cloud verification can finish independently of the phone's print/cut step.
Physical alignment and cut depth are checked when running the job on the machine.

## General cloud commands

```sh
cricut canvases list --output json
cricut canvases list --start NEXT_CURSOR --output json
cricut canvases get CANVAS_UUID --destination source.pb
cricut native decode source.pb --destination source.json
cricut native encode source.json rebuilt.pb
cricut canvases verify CANVAS_UUID rebuilt.pb --output json

cricut canvases create rebuilt.pb --output json
cricut canvases update CANVAS_UUID rebuilt.pb --expected source.pb
cricut canvases preview CANVAS_UUID preview.png
cricut canvases delete CANVAS_UUID

cricut images upload artwork.png --name 'Artwork' --output json
cricut images get --id=-123 --uuid IMAGE_UUID --destination image.pb
cricut images fill print.png --id=-123 --uuid IMAGE_UUID --file-name path.print.png
cricut images delete --id=-123 --uuid IMAGE_UUID

cricut projects identify LEGACY_NUMERIC_CANVAS_ID --output json
cricut projects get PROJECT_ID --output json
cricut projects link PROJECT_ID --output json
cricut projects delete PROJECT_ID
cricut api map --output json
cricut api schema CanvasBody --output json
```

`images fill` downloads the exact print PNG, preserving its background and
transparency. Read the image ID, UUID and `PrintMetaData.FileName` from the native
project. Omit `--uuid` for legacy images whose native UUID is empty. Downloads
write only to the local filesystem and refuse to overwrite existing files.

`canvases list` returns one page and `nextStart`. Continue until `nextStart` is null
or absent. Negative uploaded image IDs are valid. Canvas UUIDs, legacy numeric
canvas IDs and project IDs are different identifiers.

Create writes a new cloud canvas. Update requires the original canvas (`--expected` in the CLI, third argument in
`client.updateCanvas(id, edited, original)`). It rejects a changed baseline and
verifies the saved data afterward. Cricut currently ignores `If-Match` and
`If-Unmodified-Since`, confirmed on a disposable project. The result therefore
reports `atomic: false`: a simultaneous external edit during the GET/PUT window
cannot be prevented by this API. Serialize edits to a project.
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
fully transparent uploads are rejected before upload. Tracing is approximate, so
inspect small details and faint alpha in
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

Plain Print Then Cut uploads do not add Cricut's Create Sticker border, kiss-cut or
die-cut settings. Use the StickerPix builder for its supported kiss-cut workflow.
Existing native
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

Path encryption and decoding use the portable SDK codec, with no desktop binary
or subprocess. It implements the account-key envelope used by Design Space
10.16.114. Tests include independent helper-generated fixtures and bidirectional
comparisons with the installed reference helper when available. Malformed
frames and unsupported key formats are rejected.

`cricut native status --output json` still reports the installed desktop version
and schema for local interoperability checks. A desktop installation is not
needed to process paths or render supported sticker sheets. The old
`allowNativeHelper` client option is accepted for compatibility but no helper is
executed. `directDeviceSupported: false` reflects the phone handoff workflow.
```sh
cricut native status --output json
cricut paths encrypt authored-paths.json --destination encrypted.json
cricut paths parse encrypted.json --destination decoded.json
```

Each input is a JSON array of authored path strings. The codec performs no artwork
generation or automatic welding. The SDK checks encoded frames and preserves
input order. These commands do not start a physical cut.

## Upgrading from 0.3

Cloud updates now require the original canvas as the third SDK argument or CLI
`--expected` file. Login imports a session using `login(file?)` / `auth login --file`.
The old email/password browser-automation login and its Playwright dependency
have been removed. Existing access-token-only sessions still work until expiry,
then need a refresh credential or a fresh same-account desktop session.

## Errors and testing

Cloud requests have no default deadline. A supplied `timeoutMs` applies through
response consumption.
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

## Private ChatGPT MCP

The same SDK can run behind Toolcraft OAuth as a Node service on a Linux server.
Sign in on Cricut's own site, then paste the complete return URL into the connection
page. The server exchanges the one-time authorization code using PKCE and stores
the renewable session encrypted. Only the Cricut account assigned to this private
server can connect. There is no separate connection key, and the server never
collects the Cricut password. It is not a public directory app.

Cricut's desktop OAuth client accepts `https://cricut.com/callback` but does not
accept this server's callback URL or device-code login. The registered callback
can display a page-not-found message in a normal browser. Copy its full address
after signing in and paste it back into the connection page. The code and state
must belong to that browser's current connection attempt. After completion, the
browser returns to the MCP client automatically.

```mermaid
flowchart LR
    ChatGPT --> OAuth[Private OAuth]
    OAuth --> Tools[Toolcraft MCP]
    Tools --> Workspace[Session's in-memory SafeFS and safe-bash]
    Workspace --> Images[ImageMagick Wasm]
    Workspace --> Client[Cricut SDK]
    Client --> Cloud[Cricut API]
    Client --> Renderer[Preview worker]
    OAuth --> Storage[SQLite with encrypted credentials on persistent disk]
    Client --> Storage
    Workspace -->|Graceful shutdown| Archive[Session directory on persistent disk]
    Archive -->|Startup restore| Workspace
```

`workspace__exec` runs the CLI and image tools. `workspace__import` accepts ChatGPT
attachments and `workspace__read` returns text or inline image previews. Finished
artwork is saved to the owner's Cricut account through the CLI. There is no file
export endpoint. Imports are restricted to HTTPS ChatGPT attachment hosts.
Attachment requests never forward Cricut credentials.

The iterative artwork loop includes ImageMagick, SVG optimization/rendering
(`svgo`, `rsvg-convert`), FFmpeg/FFprobe, jq, XML tools, archives, search and hashes.
Render a PNG preview, inspect it, edit the source and render again. The app does
not impose quotas on files, output, memory, execution time or command counts.
Shared library budgets are opt-in for callers. Compiled engines still have their
own address-space and implementation constraints, and actual host memory is finite.
Binary output belongs in workspace files. Host devices, general network access
and desktop helpers are not available. Inspect installed commands with `compgen -c`
and codecs with `ffmpeg -encoders`.

Start an artwork session by omitting `session_id` from exec or import. Both return
the new ID. Pass that ID to subsequent calls; read requires it. Each session has
its own memory filesystem, cwd and shell variables, plus a private
`DATA_DIR/sessions/ID` directory. IDs are owned by the authenticated Cricut account
and remain usable across HTTP reconnects and process restarts. They do not depend
on MCP transport sessions or assume one transport session per ChatGPT conversation.
On SIGTERM or SIGINT the server drains requests, saves each workspace as an
AES-256-GCM encrypted ZIP, and exits. A session restores its ZIP when first used
after startup. Checkpoints do not expire. There is no per-operation
checkpoint. Crashes and forced termination can lose changes since the last save.
Use separate sessions for unrelated work and save finished projects to Cricut.
OAuth records and renewable Cricut credentials
are committed immediately to SQLite on the persistent disk.
Disconnecting a ChatGPT OAuth grant does not delete the separately provisioned
owner account. Keep the encryption key stable and run only one server process for
this account. The workspace key is derived separately from the OAuth storage key.
The ZIP survives process replacement on the same disk. A different server needs
a copy of the checkpoint and the same key. No backup service is configured.

The SDK defaults to disk. `createCricutSDK({ fs })` accepts a Toolcraft filesystem
adapter. Binary operations require `readBytes`, and sheet creation and nesting
require `mkdir` and `rm`. Nesting resolves relative sheet paths from the manifest
directory within that adapter. Hosted commands use SafeFS memory and have no host
filesystem or general network capability.
`stickers preview`, `stickers nest`, and `paths` run inside the hosted command
adapter. Native path decoding is in-process, with credentials and account keys
kept outside the workspace. Desktop login and host-inspecting `native status`
stay local. Geometry checks, image uploads and cloud reads/saves are available.
Unsupported bitmap adjustments, hidden contours or native shapes are rejected
rather than presented as verified previews.

The packaged [Cricut skill](skills/cricut/SKILL.md) is also served as MCP instructions
and an authenticated skill resource.

Start with Node 22.13+ using `npm start`. Set `PUBLIC_URL` to the HTTPS `/mcp` URL,
`DATA_DIR` to persistent private storage, and `OAUTH_STORAGE_KEY` to a base64
32-byte random key. The former `CONNECTION_KEY_SHA256` setting is unused.
For initial owner assignment, provision a fresh, independently issued renewable session through standard input to
`node dist/provision.js`. Do not put Cricut credentials in shell arguments,
workspace files or tool parameters. Do not provision the desktop app's refresh
session: the host renews only its separately stored credentials and never falls
back to desktop or local CLI sessions. Subsequent connections replace that owner's
stored credentials with a fresh session from Cricut sign-in. If the stored login
has been revoked or cannot renew, reconnect through the same sign-in flow.

For a personal VPS, use systemd and Caddy. No Docker or separate database process
is needed, and apps share the server's memory without fixed per-app allocations.
Build the checkout in `/opt/cricut-mcp`, create the `cricut-mcp` system user, put
the environment settings in a root-readable `/etc/cricut-mcp.env` (mode 0600),
and deploy with the script below, which installs [the systemd unit](deploy/cricut-mcp.service). It uses
`/var/lib/cricut-mcp` for persistent state and waits for graceful shutdown to
finish. Provision the account before starting the service. Keep the service
stopped when running the provisioning command against its SQLite database.

The server binds to `127.0.0.1:8080` by default. Point a domain at the VPS and
configure Caddy with `reverse_proxy 127.0.0.1:8080`. Set `PUBLIC_URL` to that
domain's HTTPS `/mcp` URL. Caddy manages TLS. Give other apps their own local
ports and persistent directories.

Once the server, systemd service and Caddy are configured, deploy a committed
revision with SSH access as root:

```sh
./deploy/deploy.sh root@your-server
```

The script uploads `HEAD`, verifies and installs Node 26.15.0 for Linux x64 in that
release, installs dependencies and runs the tests while the current service stays
running. The system Node installation is unchanged. It then waits for a
graceful stop, switches `/opt/cricut-mcp` to the new release, and checks local MCP
authentication and public HTTPS OAuth discovery. Failed health checks restore
the previous release and its systemd unit, including its runtime. After success the old code is removed. Credentials and
workspace data stay in `/var/lib/cricut-mcp` throughout.

The systemd service writes complete MCP request/response traces to
`/var/log/cricut-mcp/trace.jsonl`. Each request has a unique `callId`, method and
parameters. Its response has the same ID, duration and full result, including
shell stdout, stderr and exit code. Image results include their base64 data.
OAuth diagnostics report stages and HTTP status without codes, tokens, cookies
or callback addresses. Signed attachment URLs are redacted. The directory is
private to the service and root. Outside systemd, traces go to stdout unless
`LOGS_DIRECTORY` names an existing private directory.

Registered shell commands also emit start/end/error records with `commandId`,
the parent MCP `callId`, arguments, duration and exit status. This separates
individual renders, uploads and builds inside a long shell loop. Memory
snapshots use bytes, CPU deltas use microseconds, and `processPeakRssKiB` is the
process lifetime high-water mark in KiB. These are process-wide measurements,
so overlapping calls and garbage collection can affect them. They are not
exclusive per-call allocation counts or proof of a leak. Long-poll subscription
durations should be excluded from artwork latency statistics.

Cloud previews render in a worker thread so CPU work does not block the server.
The worker receives only the canvas and image bytes, without credentials, and
exits after each render. `preview.render` records share the MCP `callId` and
report renderer duration alongside process CPU and memory measurements. Workers
share the server's process, so these CPU and RSS figures include concurrent work.
Heap and buffer fields are sampled in the server's isolate. Releasing render buffers does not necessarily lower RSS immediately because the
native allocator can retain freed pages. The synchronous `renderStickerPix` SDK
function continues to render in the caller's thread.

```sh
ssh root@your-server 'tail -f /var/log/cricut-mcp/trace.jsonl'
ssh root@your-server 'journalctl -u cricut-mcp --since "20 minutes ago" -o short-iso'
ssh root@your-server 'systemctl status cricut-mcp-logrotate.timer'
```

Deployment installs a dedicated logrotate timer. It checks hourly, rotates daily
or above 100 MiB, keeps up to 14 archives with maximum age 14 days, and compresses
older archives. The threshold is checked periodically, not a hard disk cap.
Logging reopens the file for each record, so rename-based rotation needs no
service restart. Inspect `trace.jsonl.1` and compressed archives for older calls.
Startup, shutdown and logging failures remain in the system journal.

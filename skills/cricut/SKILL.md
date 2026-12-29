---
name: cricut
description: Prepare artwork and manage private Cricut Design Space cloud projects using an in-memory workspace, safe-bash, and ImageMagick. Use for image preparation, StickerPix sheets, native canvas editing, previews, and Design Space handoff.
---

Use workspace exec for the Cricut CLI and ordinary file operations. Begin with `cricut --help` and command-specific `--help`. Use `--output json` for structured results. Discover installed shell commands with `compgen -c`.

The workspace belongs to the connected owner and is shared by this owner's chats. Files, current directory and shell variables stay in memory between tool calls and HTTP reconnects. On graceful shutdown the server saves an encrypted ZIP on its persistent disk and restores it on startup. Checkpoints expire after 30 days. A crash or forced kill can lose changes since the last successful shutdown. Use distinct directories for unrelated tasks and export important outputs. A workspace path is not a ChatGPT attachment or a file on the user's computer.

Import attachments with workspace import and an absolute destination such as `/artwork.png`. Read previews with workspace read. Export produces a download link valid for 10 minutes. Anyone holding that link can download the file during that period. Imports are limited to 20 MiB and the workspace to 128 MiB. Text previews are limited to 128 KiB, image previews to 4 MiB.

Prepare images with `magick` and inspect them with `identify`. Preserve transparency for Print Then Cut PNGs. Resize a copy for previews. Keep source artwork intact. The shell has no host disk access or general network access. It has no Cricut passwords or tokens. Desktop login, proprietary path-helper commands, `stickers preview`, `stickers nest`, and host-inspecting `native status` are unavailable. Static schema metadata remains available through `api schema`. ImageMagick artwork previews and geometry checks for separated sticker bounds remain available. Checks and cloud saves reject overlapping sticker bounds that require native contour proof; do not describe these layouts as verified. ImageMagick previews do not prove cut outlines. Verify the final cut outline in Design Space.

Use physical dimensions in inches. Start StickerPix work with `cricut stickers requirements` and validate the layout before uploading or saving. Inspect the local preview and run geometry checks before changing a saved project. Creating, replacing, and deleting cloud projects changes the user's actual Cricut account. Follow the user's requested scope and do not delete unrelated projects or uploaded artwork.

Read relevant files and CLI help instead of guessing the native protobuf schema. Use native encode/decode through the filesystem adapter. Before editing, save the original canvas to a separate file. Update with `cricut canvases update ID edited.pb --expected original.pb`; stale edits are rejected and saved content is verified, but the Cricut API does not provide atomic updates. Return the Design Space project link when available.

This service prepares and saves artwork. Physical printing, calibration, mat setup and cutting happen in Cricut Design Space. Do not claim to operate a connected cutter or promise equivalence with every Design Space operation.

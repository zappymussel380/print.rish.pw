# OrcaSlicer profiles & slicing

Every quote is backed by a real headless OrcaSlicer run — no estimation. This
document covers the pinned version, the committed profiles, and how the worker
invokes the CLI.

## Version

Pinned to **OrcaSlicer v2.5.3** (`ORCA_VERSION` in `docker/worker.Dockerfile`).
The AppImage is extracted at image-build time (`--appimage-extract`; FUSE is
unavailable in containers) into `/opt/orca`, and run via `xvfb-run` because the
CLI still initialises wxWidgets/GL on some paths.

Since 2.5 the AppImage ships its system presets only as compiled per-vendor
caches (`resources/profiles/<vendor>.opc`), not JSON. The image therefore also
carries the release tag's `resources/profiles` JSON at `/opt/orca-profiles`
(`ORCA_SOURCE_COMMIT`, checked against the caches at build time). That is what
`flatten-orca-profiles.py` and uploaded-preset resolution read.

2.5 presets also `include` shared templates (G-code, filament-family settings)
besides `inherits`. Flattening merges the `inherits` chain, then each included
template's settings in order, then the preset's own keys — the order Orca loads
them in.

**2.4.2 → 2.5.3 (2026-12-13):** re-flattened. Upstream's A1 processes moved
sparse infill from crosshatch to grid and refreshed the A1 start/end G-code. On
13 real customer models, grams changed by 0 to −3% (largest part −3.1%) and
estimated time by −1 to −8% against 2.4.2.

The persistent cache version is independently pinned in
`packages/shared/src/settings-key.ts`. Any Orca/profile change that can affect
toolpaths must bump `SLICE_PIPELINE_VERSION`; otherwise old price statistics
would be reused under the new slicer.

## The committed, flattened profiles

`apps/worker/profiles/` holds eleven standalone JSON profiles:

| File | Source (Bambu A1) |
| --- | --- |
| `machine.bbl-a1-04.json` | Bambu Lab A1 0.4 nozzle |
| `process.0.12.json` / `.0.16.json` / `.0.20.json` | 0.12 Fine / 0.16 Optimal / 0.20 Standard |
| `filament.pla.json` | Numakers PLA+ (density 1.26) |
| `filament.pla-aesthetic.json` | Numakers PLA Silk (density 1.32) |
| `filament.pla-cf.json` | Numakers PLA-CF (density 1.22) |
| `filament.petg.json` | Numakers PETG HS (density 1.28) |
| `filament.petg-premium.json` | Numakers PETG-CF (density 1.25) |
| `filament.abs.json` | Orca Generic ABS @BBL A1 (density 1.04) |
| `filament.asa.json` | Orca Generic ASA @BBL A1 (density 1.04) |
| `filament.tpu.json` | Orca Generic TPU @BBL A1 (density 1.24) |

Each material tier maps to one filament profile (`filamentProfile` in
`apps/worker/src/config.ts`).

**Grams — and therefore price — scale with `filament_density ×
filament_flow_ratio`**, not density alone. Measured on the 20 mm calibration
cube at 0.20 mm / 15% (2026-09-12), and reproduced exactly by that product:

| Profile | Density | Flow ratio | Grams |
| --- | --- | --- | --- |
| Bambu PLA Basic (previous `filament.pla.json`) | 1.26 | 0.980 | 3.67 |
| Numakers PLA+ (`filament.pla.json`) | 1.26 | 1.009 | 3.78 |
| Numakers PLA Silk (`filament.pla-aesthetic.json`) | 1.32 | 0.950 | 3.73 |
| Numakers PLA-CF (`filament.pla-cf.json`) | 1.22 | 0.950 | 3.45 |
| Numakers PETG HS (`filament.petg.json`) | 1.28 | 0.980 | 3.73 |
| Numakers PETG-CF (`filament.petg-premium.json`) | 1.25 | 0.960 | 3.57 |
| Generic ABS (`filament.abs.json`) | 1.04 | 0.950 | see below |
| Generic ASA (`filament.asa.json`) | 1.04 | 0.950 | see below |
| Generic TPU (`filament.tpu.json`) | 1.24 | 1.000 | see below |

Two tiers span several filament lines and slice them all with one preset, so
some lines in them are quoted slightly light:

- **Aesthetic PLA** uses the Silk preset for matte, metallic, starlight, glow,
  stone and wood too. Numakers' own Matte preset (density 1.32, flow 1.009)
  weighs ~6% more than Silk, so matte prints are quoted ~6% under their true
  filament use. There is no A1 preset for metallic/starlight/glow/stone, nor for
  wood on the A1.
- **PETG Premium** uses the PETG-CF preset for translucent PETG too, ~4% lighter
  than the PETG HS preset that plain translucent would slice with.

Splitting a line into its own tier (and profile) removes its error.

**ABS and ASA** have no supplier preset: `flatten-orca-profiles.py` flattens
Orca's own `Generic ABS/ASA @BBL A1` and `overlay-numakers-profiles.py` ships
them base-only (same cleanup as every other profile). The A1 is open-frame and
Bambu does not recommend ABS/ASA on it (warping on large flat parts, fumes), so
both tiers ship disabled until the operator chooses to offer them.

**TPU** is shipped the same way, from Orca's `Generic TPU @BBL A1` (95A, max
3.2 mm³/s, so it prints slowly). It is fed from the external spool, never the
AMS, and ships disabled.

### Filament profiles: Numakers presets over a Bambu base

The filament profiles are the supplier's own presets from
<https://wiki.numakers.com/printing-tips/printer-profiles>, committed verbatim in
`scripts/profile-sources/numakers/`. They are exported flattened but not
uniformly (PETG-CF carries 73 keys where the rest carry ~108), and any key the CLI
does not receive falls back to Orca's built-in default. So
`scripts/overlay-numakers-profiles.py` lays each preset over the flattened Bambu
base for its family (`scripts/profile-sources/bambu-pla-basic.json` /
`generic-petg.json`): every key the base has is present, and every value
Numakers set wins. Re-run it after refreshing a vendor preset.

**Why flattened?** The stock profiles use `inherits:` chains. The OrcaSlicer CLI
does **not** resolve inheritance when given a profile directly — an un-flattened
profile yields `filament_density = 0` and empty weights. So each profile is
flattened (its full inheritance chain merged) once and committed.

### Re-flattening (Orca upgrade or profile change)

`scripts/flatten-orca-profiles.py` walks the `inherits` chain (and `include`s)
from the worker image's `/opt/orca-profiles/BBL/` and writes flattened JSONs, validating that
`filament_density > 0`. Filament presets land in `scripts/profile-sources/` as
overlay bases, never in `apps/worker/profiles/`, so re-flattening cannot clobber
the Numakers profiles. Re-run it against the new AppImage, then re-run
`overlay-numakers-profiles.py`, then the smoke check below before committing.

## How the worker slices

Per job (`apps/worker/src/orca.ts`):

1. Load the flattened process profile for the chosen layer height and **merge the
   customer's overrides into it** (the CLI can't take a partial override file):
   - infill → `sparse_infill_density = "<n>%"`
   - supports Off → `enable_support = "0"`; Auto → `"1"`; Always → `"1"` +
     `support_threshold_angle = "80"`
   Write the complete profile to `job-process.json`.
2. Invoke (essential flags):
   ```
   XDG_RUNTIME_DIR=/tmp/xdg xvfb-run -a /opt/orca/AppRun \
     --datadir <tmp> \
     --load-settings "machine.bbl-a1-04.json;job-process.json" \
     --load-filaments "filament.<material>.json" \
     --orient 1 --arrange 1 --slice 0 \
     --export-3mf out.3mf --outputdir <workdir> <model>
   ```
   Gotchas baked in: `--export-3mf` takes a **bare** filename + `--outputdir`;
   `XDG_RUNTIME_DIR` must exist (0700) or 3MF export fails.
3. Parse `Metadata/slice_info.config` from the exported 3MF:
   `prediction` (seconds), `weight`/`used_g` (grams), `used_m` (metres),
   `support_used` (bool).

Colour and quantity **never** touch slicing — colour is a record field, quantity
is a price multiplier.

## Thumbnails

The CLI (`--slice 0`) does **not** emit a plate thumbnail, so the worker
rasterises its own from the parsed mesh — a small dependency-free software
renderer (`packages/geometry/src/thumbnail.ts` + `png.ts`), no GL, no native
modules.
Thumbnails are written beside the model file under `uploads/thumbs/`.

## Smoke / upgrade gate

After any Orca or profile change, slice the bundled calibration cube
(`apps/worker/test-fixtures/calibration-cube.stl`) for every material × three
layer heights and confirm the reported grams land in a sane band. A 20 mm cube at
PLA/0.20/15% is ~5 g. If weights come back empty or zero, the inheritance
flattening is stale — re-run the flatten script.
Only deploy after updating the pinned AppImage SHA-256 and cache pipeline
version as well.

The CI HTTP funnel deliberately uses fixed synthetic measurements to test the
upload, job queue, checkout, and PDF integration without downloading Orca. It does
not exercise profiles or toolpaths and never replaces this real calibration
cube smoke/upgrade gate.

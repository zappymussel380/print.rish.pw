#!/usr/bin/env python3
"""Flatten OrcaSlicer vendor profiles into standalone JSONs.

OrcaSlicer's CLI loads profile files passed via --load-settings/--load-filaments
verbatim: it does NOT resolve their `inherits` chains (observed on v2.4.1 —
filament_density arrives as "0" and slice_info weight is empty), nor the
templates 2.5+ presets `include`. This script walks both inside the release's
preset JSON (the worker image's /opt/orca-profiles; the 2.5 AppImage itself only
ships compiled caches) and emits fully-merged profiles for the Bambu Lab A1 /
0.4 mm nozzle setup we ship.

Run inside the worker image (see docs/ORCA-PROFILES.md):

  docker run --rm -v "$PWD/apps/worker/profiles:/out" print-worker \
    python3 /out/../scripts/... # or copy the script in; see docs

Usage: flatten-orca-profiles.py <resources/profiles/BBL dir> <output dir>
"""
import json
import sys
from pathlib import Path

VENDOR_DIRS = ["machine", "process", "filament"]

# (source profile name, output filename) — the presets print.rish.pw builds on.
TARGETS = {
    "machine": [("Bambu Lab A1 0.4 nozzle", "machine.bbl-a1-04.json")],
    "process": [
        ("0.12mm Fine @BBL A1", "process.0.12.json"),
        ("0.16mm Optimal @BBL A1", "process.0.16.json"),
        ("0.20mm Standard @BBL A1", "process.0.20.json"),
    ],
    # Filament presets are overlay BASES, not shipped profiles: the worker slices
    # with the supplier's own presets laid on top (overlay-numakers-profiles.py).
    "filament": [
        ("Bambu PLA Basic @BBL A1", "bambu-pla-basic.json"),
        ("Generic PETG @BBL A1", "generic-petg.json"),
        # No supplier preset for these: shipped as the flattened base itself.
        ("Generic ABS @BBL A1", "generic-abs.json"),
        ("Generic ASA @BBL A1", "generic-asa.json"),
        ("Generic TPU @BBL A1", "generic-tpu.json"),
    ],
}

# Where each kind is written. Filament bases stay out of apps/worker/profiles so
# re-flattening can never overwrite the Numakers profiles the worker ships.
BASE_DIR = Path(__file__).resolve().parent / "profile-sources"


def build_index(vendor_root: Path) -> dict[str, Path]:
    """Map every profile `name` to its file across the vendor tree."""
    index: dict[str, Path] = {}
    for sub in VENDOR_DIRS:
        for f in sorted((vendor_root / sub).rglob("*.json")):
            try:
                name = json.loads(f.read_text())["name"]
            except (json.JSONDecodeError, KeyError):
                continue
            index[name] = f
    return index


# Preset metadata, never configuration: an `include`d template never carries it
# in (the keys OrcaSlicer's JSON loader keeps out of a preset's config). Same
# set as PRESET_META_KEYS in apps/worker/src/profile-gen.ts.
PRESET_META_KEYS = {
    "version", "is_custom_defined", "url", "name", "type", "setting_id", "filament_id",
    "from", "description", "instantiation", "inherits", "include", "renamed_from",
}


def resolve(name: str, index: dict[str, Path], seen: tuple[str, ...] = ()) -> dict:
    """The preset with its `inherits` chain merged, then (OrcaSlicer 2.5+) each
    `include`d template's settings in order, then its own keys: the order
    OrcaSlicer itself loads a system preset in."""
    if name in seen:
        raise RuntimeError(f"inheritance cycle: {' -> '.join(seen + (name,))}")
    if name not in index:
        raise RuntimeError(f"profile not found: {name!r} (needed by {seen[-1] if seen else '?'})")
    data = json.loads(index[name].read_text())
    parent_name = data.pop("inherits", None)
    includes = data.pop("include", None) or []
    if isinstance(includes, str):
        includes = [includes]
    merged = resolve(parent_name, index, seen + (name,)) if parent_name else {}
    for include in includes:
        template = resolve(include, index, seen + (name,))
        merged.update({k: v for k, v in template.items() if k not in PRESET_META_KEYS})
    merged.update(data)  # the preset's own keys win
    return merged


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    vendor_root, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)
    index = build_index(vendor_root)

    for kind, targets in TARGETS.items():
        for source_name, out_name in targets:
            profile = resolve(source_name, index)
            # Sanity: flattened filament profiles must carry a real density.
            if kind == "filament":
                density = float(profile.get("filament_density", ["0"])[0])
                if density <= 0:
                    raise RuntimeError(f"{source_name}: flattened but density still 0")
            dest = BASE_DIR if kind == "filament" else out_dir
            (dest / out_name).write_text(json.dumps(profile, indent=2) + "\n")
            print(f"{out_name}  <-  {source_name}  ({len(profile)} keys)")


if __name__ == "__main__":
    main()

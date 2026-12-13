# Slicing worker: Node 24 runtime + OrcaSlicer (headless via xvfb). Bun builds
# the worker into self-contained bundles (dist/); Node runs them, because the
# untrusted parse child's heap ceiling (--max-old-space-size) is a V8 flag.
#
# Base is ubuntu:24.04 to match the glibc/webkit the upstream AppImage is built
# against (asset: OrcaSlicer_Linux_AppImage_Ubuntu2404_*). The AppImage is
# extracted at build time because FUSE is unavailable inside containers.

FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS node-runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# ---------- stage 1: fetch + extract OrcaSlicer ----------
# Upstream publishes no 26.04 AppImage; the Ubuntu2404 build is what ships, and
# it runs on this base (verified by an image-level slice of a real STL). Keep
# the AppImage name pinned to 2404 even as the base moves forward.
FROM ubuntu:26.04@sha256:678c6550cc43645e08669028bc177f50be4e7c5b8cca677067b1914d4afc7a03 AS orca

ARG ORCA_VERSION=2.5.3
ARG ORCA_SHA256=9f267beb0d6264d0326c888616d2a5a81461acb847de1c44a5a3178b3049b89a
ADD https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/OrcaSlicer_Linux_AppImage_Ubuntu2404_V${ORCA_VERSION}.AppImage /tmp/orca.AppImage
# The headless worker never opens Orca's bundled GUI guide/include pages. Their
# Swiper 7 copy is affected by GHSA-hmx5-qpq5-p643; remove the unused JavaScript
# instead of carrying an exploitable package into the runtime.
RUN echo "${ORCA_SHA256}  /tmp/orca.AppImage" | sha256sum -c - \
    && chmod +x /tmp/orca.AppImage \
    && cd /tmp \
    && /tmp/orca.AppImage --appimage-extract >/dev/null \
    && rm -rf /tmp/squashfs-root/resources/web/guide/swiper \
        /tmp/squashfs-root/resources/web/include/swiper \
    && mv /tmp/squashfs-root /opt/orca \
    # Orca runs as a per-job sandbox uid, never as the owner of these files.
    # 2.5 extracts hundreds of directories as 0700 root, so a real slice fails
    # with "Permission denied" while a root-run check passes. Make the tree
    # world-readable, nothing writable.
    && chmod -R u+rwX,go+rX,go-w /opt/orca \
    && rm /tmp/orca.AppImage

# Since 2.5 the AppImage carries its system presets only as compiled per-vendor
# caches (resources/profiles/<vendor>.opc). Resolving an uploaded preset's
# `inherits`/`include` and scripts/flatten-orca-profiles.py read them as JSON,
# so take the very presets those caches were built from: the release tag's
# resources/profiles, pinned by commit. ORCA_SOURCE_COMMIT must be the commit
# of tag v${ORCA_VERSION}; the check below fails the build otherwise.
# (Approach from mokshmridul's PR #218.)
ARG ORCA_SOURCE_COMMIT=40c05129f566f3aef354ef4f9a6b3761fc678365
ADD https://github.com/OrcaSlicer/OrcaSlicer.git#${ORCA_SOURCE_COMMIT}:resources/profiles /tmp/orca-profiles
# Keep only the preset JSON, and require every compiled cache to match its
# JSON's vendor version. The cache header is "ZCRO", then little-endian u64
# fields: at byte 24 the vendor name's length and the name, then the version's
# length and the version, which OrcaSlicer writes with four parts ("03.00.13"
# in re3D.json is "3.0.0.13"). So compare the nonzero parts.
RUN set -e; \
    find /tmp/orca-profiles -type f ! -name '*.json' -delete; \
    nonzero() { tr '.' '\n' | sed 's/^0*//' | grep . | paste -sd. -; }; \
    checked=0; \
    for opc in /opt/orca/resources/profiles/*.opc; do \
        vendor=$(basename "$opc" .opc); \
        json="/tmp/orca-profiles/$vendor.json"; \
        [ -f "$json" ] || { echo "FATAL: no JSON presets for $vendor" >&2; exit 1; }; \
        [ "$(head -c 4 "$opc")" = ZCRO ] || { echo "FATAL: $opc is not an OrcaSlicer preset cache" >&2; exit 1; }; \
        name_len=$(od -An -tu8 -j 24 -N 8 "$opc" | tr -d ' '); \
        ver_len=$(od -An -tu8 -j $((32 + name_len)) -N 8 "$opc" | tr -d ' '); \
        cached=$(dd if="$opc" bs=1 skip=$((40 + name_len)) count="$ver_len" 2>/dev/null); \
        shipped=$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[0-9.]+"' "$json" | head -n1 | grep -oE '[0-9][0-9.]*'); \
        [ -n "$shipped" ] && [ "$(printf '%s' "$shipped" | nonzero)" = "$(printf '%s' "$cached" | nonzero)" ] \
            || { echo "FATAL: $vendor presets are $shipped, its OrcaSlicer cache $cached: ORCA_SOURCE_COMMIT is not v${ORCA_VERSION}" >&2; exit 1; }; \
        checked=$((checked + 1)); \
    done; \
    [ "$checked" -gt 0 ] || { echo "FATAL: no OrcaSlicer preset caches found" >&2; exit 1; }; \
    echo "OrcaSlicer presets: $checked vendors match their caches"; \
    mv /tmp/orca-profiles /opt/orca-profiles; \
    chmod -R u+rwX,go+rX,go-w /opt/orca-profiles

# ---------- stage 2: production worker dependency tree ----------
FROM node-runtime AS app-build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
RUN corepack enable && corepack prepare pnpm@11.12.0 --activate
WORKDIR /build
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/geometry/package.json packages/geometry/
COPY apps/worker/package.json apps/worker/
RUN pnpm install --frozen-lockfile --filter "@print/worker..."
COPY packages ./packages
COPY apps/worker ./apps/worker
# Every dependency is bundled into dist/, so the runtime needs no node_modules:
# just the bundles, the committed profiles and the manifest (ESM "type").
RUN pnpm --filter @print/worker build \
    && mkdir -p /opt/worker-app \
    && cp -r apps/worker/dist apps/worker/profiles apps/worker/package.json /opt/worker-app/ \
    && chmod -R a+rX,go-w /opt/worker-app

# ---------- stage 3: runtime ----------
FROM ubuntu:26.04@sha256:678c6550cc43645e08669028bc177f50be4e7c5b8cca677067b1914d4afc7a03

ARG ORCA_VERSION=2.5.3
ENV ORCA_VERSION=${ORCA_VERSION} \
    ORCA_BIN=/opt/orca/AppRun \
    ORCA_PROFILES_ROOT=/opt/orca-profiles \
    NODE_ENV=production \
    DEBIAN_FRONTEND=noninteractive

# OrcaSlicer runtime dependencies (GUI toolkit links even in CLI mode) + xvfb
# for the virtual display, + Node 24 for the queue worker, + OpenCASCADE's
# DRAW harness (occt-draw) for STEP→STL conversion in the parse sandbox.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        xvfb \
        libgl1 \
        libegl1 \
        libglu1-mesa \
        libgtk-3-0 \
        libwebkit2gtk-4.1-0 \
        libgstreamer1.0-0 \
        libgstreamer-plugins-base1.0-0 \
        locales \
        occt-draw \
        util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && sed -i 's/# en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
    # DRAW dlopens its plugins by unversioned soname (libTKXSDRAW.so, ...), but
    # Ubuntu ships those symlinks only in the -dev packages. The versioned
    # suffix tracks the OpenCASCADE release — .so.7 under 24.04's OCCT 7.6,
    # .so.7.9 under 26.04's 7.9.2 — so derive the target rather than hardcode
    # it. A hardcoded suffix that matches nothing is not caught by the shell:
    # the unexpanded pattern is passed through literally and `ln -sf` happily
    # creates a dangling link named "libTK*.so", so the image builds green and
    # STEP conversion fails only at runtime. Assert instead.
    && linked=0 \
    && for f in /usr/lib/x86_64-linux-gnu/libTK*.so.*; do \
           [ -e "$f" ] || continue; \
           target="${f%%.so.*}.so"; \
           [ -e "$target" ] || ln -sf "$f" "$target"; \
           linked=$((linked + 1)); \
       done \
    && if [ "$linked" -eq 0 ] || [ ! -e /usr/lib/x86_64-linux-gnu/libTKXSDRAW.so ]; then \
           echo "FATAL: OpenCASCADE plugin symlinks missing; STEP conversion would break" >&2; \
           exit 1; \
       fi

ENV LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

# Copy the official Node image runtime instead of executing a remote repository
# setup script during the build.
COPY --from=node-runtime /usr/local /usr/local
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=orca /opt/orca /opt/orca
COPY --from=orca /opt/orca-profiles /opt/orca-profiles

# Orca writes config/caches on startup; give it a writable, throwaway home.
ENV HOME=/tmp/orca-home \
    ORCA_DATADIR=/tmp/orca-data
RUN groupadd -g 1001 worker \
    && useradd -m -u 1001 -g 1001 worker \
    && mkdir -p /tmp/orca-home /tmp/orca-data /tmp/xdg /tmp/slice-jobs /data/uploads /data/pdfs /data/db \
    && chown -R worker:worker /tmp/orca-home /tmp/orca-data /tmp/xdg /tmp/slice-jobs /data/uploads /data/pdfs /data/db \
    && chmod 0700 /data/uploads /data/pdfs /data/db

WORKDIR /app
COPY --from=app-build /opt/worker-app ./worker

# The trusted orchestrator starts as root with a small capability allowlist. It
# launches each concurrent Orca through setpriv with a unique uid/gid and no
# capabilities. Orca receives only a verified private scratch copy, preventing
# it from reading the database, the upload vault, or another active job.
# The worker ships bundled JS (dist/); Bun, pnpm and other build tooling are
# intentionally absent from the runtime image.
# Standalone `docker run` fails closed as the unprivileged worker. The reviewed
# Compose service explicitly overrides this to root plus a narrow capability
# allowlist so the trusted orchestrator can drop each Orca child to a private
# credential-free UID and reap escaped descendants.
USER worker
CMD ["node", "/app/worker/dist/index.js"]

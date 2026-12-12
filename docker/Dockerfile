# syntax=docker/dockerfile:1.7
#
# print-farm: the whole print shop in one image.
#
#   docker run -d --name print-farm -p 127.0.0.1:7654:7654 \
#     -v ./data:/data ghcr.io/mokshmridul/print-farm:latest
#
# One container runs, under the s6-overlay supervisor:
#   init      first-boot secrets, data-dir ownership, nginx config, printer profiles
#   migrate   backup before an update, SQLite migrations, first-run setup code
#   web       the Bun server (pages, /assets, /api) as the unprivileged storage
#             user, on 127.0.0.1:3001
#   worker    the slicing worker on Node (root orchestrator; every OrcaSlicer and
#             parse job is dropped to its own credential-free uid)
#   nginx     the only listener visible outside: :7654, plain HTTP
#   settings  applies the owner's server settings (admin → Settings → Server)
#
# Everything durable is in /data: the SQLite database, uploads, PDFs, generated
# secrets, the printer's generated profiles and the owner's server settings.
# HTTPS is provided in front of this container (your reverse proxy,
# Cloudflare Tunnel, ...). See docs/SELF-HOSTING.md.
#
# Base is ubuntu:26.04 to match the glibc/webkit the upstream OrcaSlicer
# AppImage is built against; the AppImage is extracted at build time because
# FUSE is unavailable inside containers.

# Base images are written out on every FROM (not through an ARG) so Dependabot
# can see and bump them; keep the ubuntu digests identical.

# ---------- node runtime ----------
FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS node-runtime

# ---------- bun runtime ----------
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun-runtime

# ---------- OrcaSlicer: fetch + extract ----------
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
    # 2.5 extracts hundreds of directories as 0700 root, so every real slice
    # failed with "Permission denied" while a root-run check passed. Make the
    # tree world-readable, nothing writable.
    && chmod -R u+rwX,go+rX,go-w /opt/orca \
    && rm /tmp/orca.AppImage

# Since 2.5 the AppImage carries its system presets only as compiled per-vendor
# caches (resources/profiles/<vendor>.opc). Profile generation for a shop's
# printer and resolving an uploaded preset's `inherits`/`include` read them as
# JSON, so take the very presets those caches were built from: the release
# tag's resources/profiles, pinned by commit. ORCA_SOURCE_COMMIT must be the
# commit of tag v${ORCA_VERSION}; the check below fails the build otherwise.
ARG ORCA_SOURCE_COMMIT=40c05129f566f3aef354ef4f9a6b3761fc678365
ADD https://github.com/OrcaSlicer/OrcaSlicer.git#${ORCA_SOURCE_COMMIT}:resources/profiles /tmp/orca-profiles
# Keep only the preset JSON (covers, bed models and textures stay in /opt/orca),
# and require every compiled cache to match its JSON's vendor version. The
# cache header is "ZCRO", then little-endian u64 fields: at byte 24 the vendor
# name's length and the name, then the version's length and the version, which
# OrcaSlicer writes with four parts ("03.00.13" in re3D.json is "3.0.0.13").
# So compare the nonzero parts, which survive that either way.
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

# ---------- s6-overlay: the process supervisor ----------
FROM ubuntu:26.04@sha256:678c6550cc43645e08669028bc177f50be4e7c5b8cca677067b1914d4afc7a03 AS s6
ARG S6_OVERLAY_VERSION=3.2.3.2
ADD --checksum=sha256:5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12 \
    https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz /tmp/
ADD --checksum=sha256:e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408 \
    https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz /tmp/
RUN apt-get update && apt-get install -y --no-install-recommends xz-utils \
    && mkdir /s6root \
    && tar -C /s6root -Jxpf /tmp/s6-overlay-noarch.tar.xz \
    && tar -C /s6root -Jxpf /tmp/s6-overlay-x86_64.tar.xz

# ---------- build: server dependency tree, worker bundles ----------
FROM node-runtime AS build
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
RUN corepack enable && corepack prepare pnpm@11.12.0 --activate
WORKDIR /build
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/geometry/package.json packages/geometry/
COPY apps/server/package.json apps/server/
COPY apps/worker/package.json apps/worker/
RUN pnpm install --frozen-lockfile --filter "@print/worker..."
COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/worker ./apps/worker
# The worker: every dependency is bundled into dist/, so its runtime needs no
# node_modules — just the bundles and the manifest (ESM "type").
RUN pnpm --filter @print/worker build \
    && mkdir -p /opt/worker-app \
    && cp -r apps/worker/dist apps/worker/package.json /opt/worker-app/
# The server: Bun runs the TypeScript sources directly. A production-only
# dependency tree, in a clean copy.
RUN mkdir /opt/server-app \
    && cp -r pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json packages /opt/server-app/ \
    && mkdir /opt/server-app/apps \
    && cp -r apps/server /opt/server-app/apps/server \
    && cd /opt/server-app \
    && find . -path '*/node_modules' -prune -exec rm -rf {} + \
    && pnpm install --frozen-lockfile --prod --filter "@print/server..." \
    # Tests and their fixtures never ship.
    && find packages apps -path '*/node_modules' -prune -o -type f \
        \( -name '*.test.ts' -o -name '*.test.tsx' \) -print0 | xargs -0 rm -f \
    && rm -rf apps/server/test packages/*/fixtures \
    && chmod -R a+rX,go-w /opt/server-app /opt/worker-app

# ---------- runtime ----------
FROM ubuntu:26.04@sha256:678c6550cc43645e08669028bc177f50be4e7c5b8cca677067b1914d4afc7a03

ARG ORCA_VERSION=2.5.3
ENV ORCA_VERSION=${ORCA_VERSION} \
    NODE_ENV=production \
    DEBIAN_FRONTEND=noninteractive \
    LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8 \
    PATH=/command:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    # Stop the container when any startup step (init, migrations) fails instead
    # of serving a half-started shop.
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    # Migrations on a large database and the first printer-profile generation
    # can take a while; never time out startup.
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_KILL_GRACETIME=10000 \
    S6_SERVICES_GRACETIME=20000 \
    S6_VERBOSITY=1

# OrcaSlicer runtime dependencies (GUI toolkit links even in CLI mode) + xvfb
# for the virtual display; OpenCASCADE's DRAW harness (occt-draw) for STEP→STL
# conversion in the parse sandbox; nginx in front. The base's own packages are
# upgraded first, so a security fix published after the base image (apt's
# CVE-2026-109518, say) doesn't wait for a new base digest. The base also
# carries Canonical's pebble service manager outside dpkg, built with an old Go
# toolchain; s6 is this image's supervisor, so it goes.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
    && rm -f /usr/bin/pebble \
    && apt-get install -y --no-install-recommends \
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
        openssl \
        util-linux \
        nginx \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/sites-enabled/default \
    && sed -i 's/# en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
    # DRAW dlopens its plugins by unversioned soname (libTKXSDRAW.so, ...), but
    # Ubuntu ships those symlinks only in the -dev packages. Derive the target
    # rather than hardcode the OCCT version suffix, and assert the result: a
    # pattern that matches nothing would otherwise build green and break STEP
    # conversion only at runtime.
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

# Node for the worker (its untrusted parse child's heap ceiling is a V8 flag),
# Bun for the server. npm/Corepack/pnpm are build-time tools only.
COPY --from=node-runtime /usr/local /usr/local
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun

COPY --from=s6 /s6root/ /
COPY --from=orca /opt/orca /opt/orca
COPY --from=orca /opt/orca-profiles /opt/orca-profiles

# uid/gid 1001 owns the durable files and the database: the web runs as it and
# the worker's STORAGE_UID/GID point at it. Slicer and parser jobs get their
# own uids (1002+, 1003) and gids (3000+, 3100) at run time.
RUN groupadd -g 1001 print \
    && useradd -M -d /nonexistent -s /usr/sbin/nologin -u 1001 -g 1001 print

WORKDIR /app
COPY --from=build /opt/server-app /app
COPY --from=build /opt/worker-app /app/worker
COPY docker/proxy/nginx.conf /usr/local/lib/print-farm/nginx-site.conf.template
COPY docker/rootfs/ /
ARG VERSION=dev
ARG REVISION=unknown
# printers.tsv: every printer the shop can be set up with, for the setup tour's
# list and for checking the owner's choice (vendor, model, preset, build volume).
RUN chmod 0755 /usr/local/bin/print-farm /usr/local/lib/print-farm/*.sh \
    && find /etc/s6-overlay/s6-rc.d -name run -exec chmod 0755 {} + \
    && find /etc/s6-overlay /etc/print-farm -type d -exec chmod 0755 {} + \
    && find /etc/s6-overlay /etc/print-farm -type f -exec chmod a+r {} + \
    && printf 'print-farm %s (%s)\n' "${VERSION}" "${REVISION}" > /etc/print-farm/version \
    && mkdir -p /data /profiles \
    && node /app/worker/dist/profile-gen.js list > /etc/print-farm/printers.tsv \
    && test "$(wc -l < /etc/print-farm/printers.tsv)" -gt 100 \
    && bun --version && node --version

LABEL org.opencontainers.image.title="print-farm" \
      org.opencontainers.image.description="Instant 3D-printing quotation system: web, slicing worker (OrcaSlicer), SQLite and nginx in one image" \
      org.opencontainers.image.source="https://github.com/mokshmridul/print-farm" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

VOLUME ["/data"]
EXPOSE 7654
HEALTHCHECK --interval=15s --timeout=10s --start-period=180s --retries=5 \
    CMD ["/usr/local/bin/print-farm", "health"]
ENTRYPOINT ["/init"]

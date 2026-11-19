# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
RUN rm -f /etc/apt/sources.list.d/debian.sources \
    && printf '%s\n' \
      'Acquire::Check-Valid-Until "false";' \
      > /etc/apt/apt.conf.d/99snapshot \
    && printf '%s\n' \
      'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20260714T000000Z bookworm main' \
      'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20260714T000000Z bookworm-security main' \
      > /etc/apt/sources.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      make \
      g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY .husky/install.mjs ./.husky/install.mjs
RUN HUSKY=0 npm ci --omit=dev

FROM ${NODE_IMAGE} AS runtime-base
ENV TZ=Etc/UTC \
    NODE_ENV=production \
    MEDIA_QUALITY_CACHE_DIR=/tmp/gaia-media-quality-cache
WORKDIR /app

RUN rm -f /etc/apt/sources.list.d/debian.sources \
    && printf '%s\n' \
      'Acquire::Check-Valid-Until "false";' \
      > /etc/apt/apt.conf.d/99snapshot \
    && printf '%s\n' \
      'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20260714T000000Z bookworm main' \
      'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20260714T000000Z bookworm-security main' \
      > /etc/apt/sources.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      python3-pip \
      python3-venv \
      ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY vision/requirements.txt ./vision/requirements.txt
RUN pip3 install --no-cache-dir --break-system-packages -r vision/requirements.txt

RUN groupadd --system --gid 10001 terrarium \
    && useradd --system --uid 10001 --gid terrarium --home-dir /app --no-create-home terrarium \
    && mkdir -p /data/backup-export-staging /data/backup-restore-staging \
    && chown terrarium:terrarium /data/backup-export-staging /data/backup-restore-staging \
    && chmod 0700 /data/backup-export-staging /data/backup-restore-staging

COPY --from=deps --chown=terrarium:terrarium /app/node_modules ./node_modules
COPY --chown=terrarium:terrarium . .
RUN python3 -B -c "import cv2, numpy, PIL, vision.analysis_profile, vision.timelapse_quality, vision.timelapse_stabilization_worker"

ARG IMAGE_REVISION
ARG IMAGE_VERSION
ARG APP_DATA_FORMAT_VERSION=2
ENV IMAGE_VERSION=${IMAGE_VERSION} \
    IMAGE_REVISION=${IMAGE_REVISION} \
    APP_DATA_FORMAT_VERSION=${APP_DATA_FORMAT_VERSION}
LABEL org.opencontainers.image.title="Gaia Terrarium Tracker" \
      org.opencontainers.image.source="https://github.com/mv2sa/terrarium-tracker" \
      org.opencontainers.image.revision="${IMAGE_REVISION}" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"

EXPOSE 3003
STOPSIGNAL SIGTERM

# Existing source-based Compose installs temporarily select this root compatibility target until
# A2-13 prepares bind-mount ownership. Release builds use the final non-root target below.
FROM runtime-base AS development
CMD ["node", "server.js"]

FROM runtime-base AS runtime
USER 10001:10001
CMD ["node", "server.js"]

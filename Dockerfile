# syntax=docker/dockerfile:1
#
# platen-markdown-export with everything an export needs beside Node.js:
# WeasyPrint for the PDF, Chromium for Mermaid diagrams, and fonts.
#
#   docker build -t platen-markdown-export .
#   docker run --rm -v "$PWD:/work" platen-markdown-export report.md
#
# Not in the image: the draw.io desktop app. A `.drawio` reference is a warning
# inside the exporter, as on any machine without it.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# Dev dependencies go after the build. Optional ones stay: sharp ships its
# platform binaries as optional dependencies, and Playwright is one itself.
RUN npm run build \
 && rm -rf dist/tests dist/.tsbuildinfo \
 && chmod +x dist/index.js \
 && npm prune --omit=dev


FROM node:22-bookworm-slim

# WeasyPrint comes from PyPI, not from apt: Debian's package is years behind,
# and an older fontTools cannot subset the icon fonts a document may embed.
ARG WEASYPRINT_VERSION=70.0

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    HOME=/home/platen

WORKDIR /app
# The dependencies first and the CLI itself last: the layer below downloads
# Chromium, and it is rebuilt only when a dependency changes, not on every
# change to the source.
COPY --from=build /app/node_modules ./node_modules

# One layer for everything apt touches, so the package lists are removed in the
# layer that fetched them. `playwright install --with-deps` adds the libraries
# its Chromium build needs. git is there for `--diff <ref>`.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
        python3 python3-venv libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 \
        fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
        git ca-certificates \
 && python3 -m venv /opt/weasyprint \
 && /opt/weasyprint/bin/pip install --no-cache-dir "weasyprint==${WEASYPRINT_VERSION}" \
 && ln -s /opt/weasyprint/bin/weasyprint /usr/local/bin/weasyprint \
 && weasyprint --version \
 && node node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /app/dist/index.js /usr/local/bin/platen-markdown-export \
 # Writable by any uid: `docker run --user "$(id -u):$(id -g)"` is how output
 # lands in a mounted folder with the caller's ownership, and that uid has no
 # home of its own for the asset cache.
 && mkdir -p /home/platen /work \
 && chmod 1777 /home/platen /work

COPY --from=build /app/dist ./dist
COPY package.json ./
COPY themes ./themes
COPY templates ./templates
COPY assets ./assets
COPY schema ./schema

# Documents are data, and a diagram in one runs in a browser: not as root.
USER node
WORKDIR /work

ENTRYPOINT ["node", "/app/dist/index.js"]
CMD ["--help"]

# Patched Node 22 session image for CI scanning (and local rebuilds).
# Official node:22-bookworm-slim still ships npm with HIGH/CRITICAL library CVEs, so this
# image starts from the reviewed digest, upgrades Debian packages, then replaces the
# vulnerable npm CLI and its bundled tar.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
USER root
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g npm@12.2.3 \
 && cd /tmp \
 && npm pack tar@8.0.2 \
 && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar \
 && mkdir -p /usr/local/lib/node_modules/npm/node_modules/tar \
 && tar -xzf /tmp/tar-8.0.2.tgz -C /usr/local/lib/node_modules/npm/node_modules/tar --strip-components=1 \
 && rm -f /tmp/tar-8.0.2.tgz \
 && npm cache clean --force

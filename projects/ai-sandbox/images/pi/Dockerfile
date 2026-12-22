ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

COPY images/pi/package.json images/pi/package-lock.json /opt/sandbox/pi/
ARG PI_VERSION=1.10.0
ARG MAGIC_VERSION=0.49.153
RUN cd /opt/sandbox/pi \
    && npm ci --ignore-scripts --omit=optional --no-fund --no-audit \
    && ln -s /opt/sandbox/pi/node_modules/.bin/pi /usr/local/bin/pi \
    && test "$(pi --version)" = "$PI_VERSION" \
    && test "$(node -p 'require("./node_modules/@cortexkit/pi-magic-context/package.json").version')" = "$MAGIC_VERSION" \
    && test -r node_modules/@cortexkit/pi-magic-context/dist/index.js \
    && npm cache clean --force \
    && node -e 'require("node:sqlite")'

COPY src/pi-profiles.mjs images/pi/launch-profile.mjs /opt/sandbox/pi/
COPY images/pi/adapter.sh /opt/sandbox/adapter.sh
COPY images/base/skills.sh /opt/sandbox/skills.sh
RUN sed -i 's/\r$//' /opt/sandbox/adapter.sh /opt/sandbox/skills.sh && chmod 0755 /opt/sandbox/adapter.sh
LABEL ai-sandbox.cli-version="${PI_VERSION}" ai-sandbox.pi-profiles="v1:${PI_VERSION}:${MAGIC_VERSION}" \
      ai-sandbox.skills="v1"

USER sandbox

ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG GROK_VERSION=1.0.116
RUN set -eu; case "$(dpkg --print-architecture)" in \
      amd64) arch=x86_64; sha=96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0 ;; \
      arm64) arch=aarch64; sha=a6ca2d0d93579b4f035037e791e0c2079929a4c905ce61a6fe037ce82636f07c ;; \
      *) exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${GROK_VERSION}-linux-${arch}" -o /usr/local/bin/grok; \
    echo "$sha  /usr/local/bin/grok" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/grok; \
    test "$(su -s /bin/bash sandbox -c 'grok --version' | cut -d' ' -f2)" = "$GROK_VERSION"
LABEL ai-sandbox.cli-version="${GROK_VERSION}"

COPY images/grok/adapter.sh /opt/sandbox/adapter.sh
COPY images/base/skills.sh /opt/sandbox/skills.sh
RUN chmod 0755 /opt/sandbox/adapter.sh
LABEL ai-sandbox.skills="v1"

USER sandbox

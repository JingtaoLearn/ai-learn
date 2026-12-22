ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG CODEX_VERSION=0.179.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && test "$(codex --version)" = "codex-cli $CODEX_VERSION"
LABEL ai-sandbox.cli-version="${CODEX_VERSION}"

COPY images/codex/adapter.sh /opt/sandbox/adapter.sh
COPY images/base/skills.sh /opt/sandbox/skills.sh
RUN chmod 0755 /opt/sandbox/adapter.sh
LABEL ai-sandbox.skills="v1"

USER sandbox

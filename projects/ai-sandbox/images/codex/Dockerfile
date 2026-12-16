ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG CODEX_VERSION=latest
RUN npm install -g "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && codex --version

COPY images/codex/adapter.sh /opt/sandbox/adapter.sh
RUN chmod 0755 /opt/sandbox/adapter.sh

USER sandbox

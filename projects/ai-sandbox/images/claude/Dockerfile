ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && npm cache clean --force \
    && claude --version

COPY images/claude/adapter.sh /opt/sandbox/adapter.sh
RUN chmod 0755 /opt/sandbox/adapter.sh

USER sandbox

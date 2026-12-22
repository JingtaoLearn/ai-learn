ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG CLAUDE_CODE_VERSION=2.1.353
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && npm cache clean --force \
    && test "$(claude --version | cut -d' ' -f1)" = "$CLAUDE_CODE_VERSION"
LABEL ai-sandbox.cli-version="${CLAUDE_CODE_VERSION}"

COPY images/claude/adapter.sh /opt/sandbox/adapter.sh
COPY images/base/skills.sh /opt/sandbox/skills.sh
RUN chmod 0755 /opt/sandbox/adapter.sh
LABEL ai-sandbox.skills="v1"

USER sandbox

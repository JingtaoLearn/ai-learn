ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG COPILOT_VERSION=1.0.129
RUN npm install -g "@github/copilot@${COPILOT_VERSION}" \
    && npm cache clean --force \
    && test "$(copilot --version | head -1)" = "GitHub Copilot CLI $COPILOT_VERSION."
LABEL ai-sandbox.cli-version="${COPILOT_VERSION}"

COPY images/copilot/adapter.sh /opt/sandbox/adapter.sh
COPY images/base/skills.sh /opt/sandbox/skills.sh
RUN chmod 0755 /opt/sandbox/adapter.sh
LABEL ai-sandbox.skills="v1"

USER sandbox

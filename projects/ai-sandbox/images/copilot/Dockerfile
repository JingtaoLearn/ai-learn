ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

ARG COPILOT_VERSION=latest
RUN npm install -g "@github/copilot@${COPILOT_VERSION}" \
    && npm cache clean --force \
    && copilot --version

COPY images/copilot/adapter.sh /opt/sandbox/adapter.sh
RUN chmod 0755 /opt/sandbox/adapter.sh

USER sandbox

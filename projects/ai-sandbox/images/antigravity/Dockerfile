ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

# Install official Google Antigravity CLI (agy) native Go binary into /usr/local/bin
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin \
    && test -x /usr/local/bin/agy \
    && agy --version

COPY images/antigravity/adapter.sh /opt/sandbox/adapter.sh
RUN chmod 0755 /opt/sandbox/adapter.sh

USER sandbox

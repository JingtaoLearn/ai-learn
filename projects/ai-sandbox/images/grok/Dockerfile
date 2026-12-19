ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

# Install official xAI Grok Build CLI (grok) native Rust binary directly into /usr/local/bin
# Dereference any symlink into /root so non-root USER sandbox can execute it cleanly
RUN curl -fsSL https://x.ai/cli/install.sh | GROK_BIN_DIR=/usr/local/bin bash \
    && cp -L /usr/local/bin/grok /usr/local/bin/grok.real \
    && mv -f /usr/local/bin/grok.real /usr/local/bin/grok \
    && chmod 0755 /usr/local/bin/grok \
    && rm -rf /root/.grok /root/.local/share/grok \
    && su -s /bin/bash sandbox -c 'grok --version'

COPY images/grok/adapter.sh /opt/sandbox/adapter.sh
RUN chmod 0755 /opt/sandbox/adapter.sh

USER sandbox

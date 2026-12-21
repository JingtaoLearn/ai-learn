FROM node:22.24.0-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_OPTIONS="--dns-result-order=ipv4first" \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    TERM=xterm-256color

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    openssh-client \
    procps \
    python3 \
    python3-pip \
    python3-venv \
    ripgrep \
    tini \
    unzip \
    && dpkg-query -W > /usr/local/share/ai-sandbox-packages.tsv \
    && rm -rf /var/lib/apt/lists/*

# Ensure UID/GID 1000 exists as "sandbox" (node:22-bookworm-slim ships UID 1000 as "node")
RUN usermod -l sandbox -d /home/sandbox -m node \
    && groupmod -n sandbox node \
    && mkdir -p /workspace /opt/sandbox \
    && chown -R sandbox:sandbox /workspace /opt/sandbox

COPY images/base/sandbox-entrypoint.sh /usr/local/bin/sandbox-entrypoint
RUN chmod 0755 /usr/local/bin/sandbox-entrypoint

WORKDIR /workspace
USER sandbox

ENTRYPOINT ["/usr/local/bin/sandbox-entrypoint"]

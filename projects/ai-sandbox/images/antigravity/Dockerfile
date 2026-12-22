ARG BASE_IMAGE=ai-sandbox-base:latest
FROM ${BASE_IMAGE}

USER root

# Pin the archive and checksum from Google's platform manifests, not the moving installer.
ARG AGY_VERSION=1.6.1
ARG AGY_BUILD=5833254750781440
RUN set -eu; case "$(dpkg --print-architecture)" in \
      amd64) archive=linux-x64/cli_linux_x64.tar.gz; sha=30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0 ;; \
      arm64) archive=linux-arm/cli_linux_arm64.tar.gz; sha=285b61051acd1d6ff45caf837e7ec8c967fd19ebaae3f9f497f1e1518d90c7eed0cff59a5d210d59f52488655868e405f4fef4cd3d9c9908cd7288edf75cd474 ;; \
      *) exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION}-${AGY_BUILD}/${archive}" -o /tmp/agy.tar.gz; \
    echo "$sha  /tmp/agy.tar.gz" | sha512sum -c -; \
    tar -xzf /tmp/agy.tar.gz -C /tmp antigravity; \
    install -m 0755 /tmp/antigravity /usr/local/bin/agy; \
    rm /tmp/antigravity /tmp/agy.tar.gz; \
    test "$(agy --version)" = "$AGY_VERSION"
LABEL ai-sandbox.cli-version="${AGY_VERSION}"

COPY images/antigravity/adapter.sh /opt/sandbox/adapter.sh
COPY images/base/skills.sh /opt/sandbox/skills.sh
RUN chmod 0755 /opt/sandbox/adapter.sh
LABEL ai-sandbox.skills="v1"

USER sandbox

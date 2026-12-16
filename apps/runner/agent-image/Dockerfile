# The agent's computer (apps/runner/README.md, "The agent's computer"). Built by `just agent-image`.
# The base is a dated Debian release at least 7 days old, pinned by digest (docs/install.md, "Changing a version").
FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

ENV DEBIAN_FRONTEND=noninteractive
# `pip install` as box goes to ~/.local, in the home volume; without this Debian refuses it (PEP 668).
ENV PIP_BREAK_SYSTEM_PACKAGES=1

# The slow installs first, so a change below them rebuilds in seconds. The fonts stand in for
# Microsoft's (Arial, Times New Roman, Courier New, Calibri, Cambria) with the same metrics, so
# LibreOffice lays out a Word file's lines and pages as Word does when the agent converts one.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libreoffice-nogui \
        fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea \
    && rm -rf /var/lib/apt/lists/*

# The basics, then the everyday tools office work reaches for, so a command the agent runs is not
# missing its tool; git waits until a task needs version history.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl sudo tini procps less \
        python3 python3-pip python3-venv \
        pandoc \
        file ripgrep wget xz-utils jq poppler-utils zip unzip sqlite3 bc tree bzip2 \
    && rm -rf /var/lib/apt/lists/*

# Node.js from its official release, checked against the release's sha256, because Debian's is
# Node 20 and current MCP servers need 24 (docs/install.md, "Changing a version").
RUN version=24.24.0 \
    && case "$(dpkg --print-architecture)" in \
        amd64) arch=x64 sum=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;; \
        arm64) arch=arm64 sum=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;; \
    esac \
    && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v$version/node-v$version-linux-$arch.tar.xz" \
    && echo "$sum  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
    && rm /tmp/node.tar.xz

RUN useradd --create-home --shell /bin/bash box \
    && echo 'box ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/box \
    && chmod 0440 /etc/sudoers.d/box \
    && install -d -o box -g box /workspace

USER box
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]

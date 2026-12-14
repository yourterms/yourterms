# The agent's computer (apps/runner/README.md, "The agent's computer"). Built by `just agent-image`.
# The base is a dated Debian release at least 7 days old, pinned by digest (docs/install.md, "Changing a version").
FROM debian:trixie-20261104-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2

ENV DEBIAN_FRONTEND=noninteractive
# `pip install` as box goes to ~/.local, in the home volume; without this Debian refuses it (PEP 668).
ENV PIP_BREAK_SYSTEM_PACKAGES=1

# The slow installs first, so a change below them rebuilds in seconds. The fonts stand in for
# Microsoft's (Arial, Times New Roman, Courier New, Calibri, Cambria) with the same metrics, so
# LibreOffice lays out a Word file's lines and pages as Word does when the agent converts one.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libreoffice-nogui nodejs npm \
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

RUN useradd --create-home --shell /bin/bash box \
    && echo 'box ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/box \
    && chmod 0440 /etc/sudoers.d/box \
    && install -d -o box -g box /workspace

USER box
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]

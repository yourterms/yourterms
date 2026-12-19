#!/bin/sh
# Installs the YourTerms agent host from this release, or puts it in place of the installed one:
# install.py, run by the machine's Python 3 (docs/install.md#installing-the-agent-host). This name
# stays the one command owners run, from the unpacked release: sudo ./install.sh
exec python3 "$(dirname "$0")/install.py" "$@"

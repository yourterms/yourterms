# Front door for repeatable commands. `just` lists the recipes.

set shell := ["bash", "-euo", "pipefail", "-c"]
# On Windows, run `just` in Git Bash (docs/install.md#windows). Windows looks for a program in
# System32 before PATH, so `bash` would be WSL's there; Git's `sh` is its bash.
set windows-shell := ["sh", "-euo", "pipefail", "-c"]

# Python 3 is `python` on Windows, where `python3` can be the Microsoft Store's stand-in.
python := if os_family() == "windows" { "python" } else { "python3" }
# Python reads files as UTF-8 on every system, not in Windows' code page.
export PYTHONUTF8 := "1"

# This worktree's stack (`just up`): its name, on every Docker object it owns, and its data folder.
stack := replace_regex(lowercase(file_name(justfile_directory())), '[^a-z0-9_.-]+', '-') + "-" + replace_regex(sha256(justfile_directory()), '^(.{6}).*$', '$1')
stack_dir := justfile_directory() / ".local" / "stack"
# The model keys `just up` passes when set, each as VARIABLE=secret; any one is enough (apps/runner/README.md#configuration).
model_keys := "CLIPROXY_API_KEY=cliproxy/api_key OPENROUTER_API_KEY=openrouter/api_key ANTHROPIC_API_KEY=anthropic/api_key OPENAI_API_KEY=openai/api_key GOOGLE_API_KEY=google/api_key MISTRAL_API_KEY=mistral/api_key"

default:
    @just --list

# Once per clone or worktree: turn on the git hooks in .githooks/ (worktrees share them), generate the agent files, then install the TypeScript tools exactly as locked, which some checks run.
setup:
    git config core.hooksPath .githooks
    {{ python }} scripts/sync-agents.py
    pnpm install --frozen-lockfile

# Generate each harness's agent files from .agents/ and refresh the root AGENTS.md index (docs/harness-compatibility.md).
sync:
    {{ python }} scripts/sync-agents.py

# Check what Claude Code, Codex and opencode load in this checkout as it is and in a new worktree of it, then in each checkout given; no model calls (docs/harness-compatibility.md#the-context-check).
[no-cd]
[positional-arguments]
context-check *checkouts:
    {{ python }} {{ quote(justfile_directory() / "scripts/context-check.py") }} "$@"

# Run the doc checks, then lint and type checks (Rust's, with cargo deny, when Cargo.toml exists); run before finishing a task that changed files.
check:
    #!/usr/bin/env bash
    set -uo pipefail
    # Each failed step is named in the last line, so nobody scrolls back to find it.
    failed=""
    for check in scripts/checks/*.py; do
        case "$check" in */test_*.py) continue ;; esac  # the checks' own tests run in `just test`
        echo "==> $check"
        {{ python }} "$check" || failed="$failed, $check"
    done
    echo "==> pnpm run lint"
    pnpm run lint || failed="$failed, pnpm run lint"
    echo "==> pnpm run typecheck"
    pnpm run typecheck || failed="$failed, pnpm run typecheck"
    {{ python }} scripts/rust.py check || failed="$failed, scripts/rust.py check"
    if [ -n "$failed" ]; then echo "check: FAILED: ${failed#, }"; exit 1; fi
    echo "check: all passed"

# Run the fast tier's tests: unittest for test_*.py, Vitest, and cargo test when Cargo.toml exists (`just e2e` and `just test-containers` run the slow ones, docs/testing.md).
test:
    #!/usr/bin/env bash
    set -euo pipefail
    dirs=$(git ls-files --cached --others --exclude-standard '*test_*.py' | sed 's|/[^/]*$||' | sort -u)
    for d in $dirs; do
        echo "==> {{ python }} -m unittest in $d"
        {{ python }} -m unittest discover -s "$d" -p 'test_*.py'
    done
    echo "==> pnpm run test"
    pnpm run test
    {{ python }} scripts/rust.py test

# Replay local evidence or run one approved model case (apps/runner/prompts/README.md).
[positional-arguments]
eval *args:
    node apps/runner/scripts/eval.ts "$@"

# Run the container tests on real agent computers under gVisor, on a stack of their own (Linux with Docker and gVisor, docs/testing.md).
test-containers:
    #!/usr/bin/env bash
    set -euo pipefail
    stack="test-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
    trap 'just remove-stack "$stack"' EXIT
    just agent-image "$stack"
    YOURTERMS_TEST_STACK="$stack" pnpm exec vitest run --testTimeout 60000 --hookTimeout 60000 apps/runner/src/computer.containers.test.ts

# Build the agent's computer image as yourterms-agent:<stack> (apps/runner/agent-image); the stack defaults to this worktree's (`just up`).
agent-image stack=stack:
    docker build -t {{ quote("yourterms-agent:" + stack) }} --label {{ quote("yourterms.stack=" + stack) }} apps/runner/agent-image

# Build the desktop app and run its end-to-end flows (apps/desktop/e2e), or the flow files named, each on a virtual screen of its own on Linux; on Linux the clone's worktrees take turns (scripts/e2e-lock.py).
e2e *args:
    {{ python }} scripts/e2e-lock.py sh -c 'pnpm --filter @yourterms/desktop run package >/dev/null && cd apps/desktop && pnpm exec playwright test -c e2e "$@"' e2e {{ args }}

# Format TypeScript and the rest with Biome, and Rust with rustfmt when Cargo.toml exists.
fmt:
    pnpm run format
    {{ python }} scripts/rust.py fmt

# Start this worktree's desktop app with live reload, on its stack after `just up` here, else on the host address saved in the app (apps/desktop/README.md#running-it).
desktop:
    #!/usr/bin/env bash
    set -euo pipefail
    set --
    if [ -s .local/stack/runner/port ]; then
        set -- "--host=127.0.0.1:$(cat .local/stack/runner/port)" --user-data-dir={{ quote(stack_dir / "desktop") }}
    fi
    # The app's Restart writes this file and quits, and Forge with it: start it again.
    restart="$(mktemp -u)"
    while true; do
        YOURTERMS_RESTART_FILE="$restart" pnpm --filter @yourterms/desktop exec electron-forge start -- "$@"
        [ -e "$restart" ] || exit 0
        rm "$restart"
    done

# Package a debug build of the desktop app and start it, on this worktree's stack after `just up` here (apps/desktop/README.md#the-debug-build).
desktop-debug:
    #!/usr/bin/env bash
    set -euo pipefail
    YOURTERMS_DEBUG_BUILD="$(git rev-parse --abbrev-ref HEAD) @ $(git rev-parse --short HEAD)" pnpm --filter @yourterms/desktop run package
    out="apps/desktop/out/YourTerms Debug-{{ if os() == "macos" { "darwin" } else if os() == "windows" { "win32" } else { "linux" } }}-$(node -p process.arch)"
    case {{ os() }} in
        macos) app="$out/YourTerms Debug.app/Contents/MacOS/YourTerms Debug" ;;
        windows) app="$out/YourTerms Debug.exe" ;;
        *) app="$out/YourTerms Debug" ;;
    esac
    set --
    if [ -s .local/stack/runner/port ]; then set -- "--host=127.0.0.1:$(cat .local/stack/runner/port)"; fi
    exec "$app" "$@"

# Build the desktop app's Windows installer and update package on Windows, with the version in its package.json, into apps/desktop/out/make/squirrel.windows/x64/: YourTerms-Setup-<version>-x64.exe and YourTerms-<version>-full.nupkg (docs/releasing.md#the-windows-app).
[windows]
desktop-installer:
    pnpm --filter @yourterms/desktop exec electron-forge make --platform=win32 --arch=x64

# Build the desktop app for macOS on an Apple silicon Mac, with the version in its package.json, as a developer without a signing certificate does: packaged, signed ad hoc, which cannot update itself, as its disk image apps/desktop/out/YourTerms-<version>-arm64.dmg and its zip YourTerms-<version>-mac-arm64.zip, then started once from the image (docs/releasing.md#the-macos-app).
[macos]
desktop-dmg: desktop-mac-package (desktop-mac-sign "-") desktop-mac-check

# Package the macOS app with Electron Forge into apps/desktop/out/YourTerms-darwin-arm64/YourTerms.app, unsigned, with Electron's licences inside (docs/releasing.md#the-macos-app).
[macos]
desktop-mac-package:
    #!/usr/bin/env bash
    set -euo pipefail
    pnpm --filter @yourterms/desktop exec electron-forge package --platform=darwin --arch=arm64
    cd apps/desktop/out/YourTerms-darwin-arm64
    # The packager leaves Electron's licences beside the bundle, which the image does not hold.
    cp LICENSE LICENSES.chromium.html YourTerms.app/Contents/Resources/

# Sign the packaged macOS app with `identity`, a certificate's SHA-1 or name in the keychain search list, or "-" for ad hoc, with Apple's secure timestamp unless `timestamp` is "none" (a test certificate's), and make its disk image and zip from the same signed app; runs no npm code, so a job holding the certificate can run it (docs/releasing.md#the-macos-app).
[macos]
desktop-mac-sign identity timestamp="apple":
    #!/usr/bin/env bash
    set -euo pipefail
    version=$(python3 -c 'import json; print(json.load(open("apps/desktop/package.json"))["version"])')
    entitlements=$PWD/apps/desktop/entitlements
    layout=$PWD/apps/desktop/disk-image
    cd apps/desktop/out
    app=YourTerms-darwin-arm64/YourTerms.app
    if [ "{{ identity }}" = "-" ]; then
        # Ad hoc: the packager changed the bundle after Electron signed it, so it is signed again
        # whole. Its designated requirement names this build alone, so it cannot update itself.
        codesign --force --deep --sign - "$app"
    else
        # A certificate: the hardened runtime, which notarization needs, and the one entitlement
        # Electron's processes need under it, JIT for V8; every piece signed inside-out, nested
        # code before what holds it, as Apple asks, never with --deep. A secure timestamp keeps the
        # signature valid after the certificate expires; Apple's server gives one to Apple's
        # certificates only, so a test certificate goes without.
        timestamp=--timestamp
        if [ "{{ timestamp }}" = none ]; then timestamp=--timestamp=none; fi
        sign() { codesign --force --sign "{{ identity }}" --options runtime "$timestamp" "$@"; }
        while IFS= read -r -d '' file; do sign "$file"; done < <(find "$app/Contents/Frameworks" -type f \( -name '*.dylib' -o -name '*.so' \) -print0)
        for file in "$app"/Contents/Frameworks/*.framework/Versions/A/Helpers/* "$app"/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt; do
            if [ -f "$file" ]; then sign "$file"; fi
        done
        for framework in "$app"/Contents/Frameworks/*.framework; do sign "$framework"; done
        for helper in "$app"/Contents/Frameworks/*.app "$app"; do sign --entitlements "$entitlements/app.plist" "$helper"; done
    fi
    # With a broken signature macOS would call the download damaged and offer no way to open it.
    codesign --verify --deep --strict --verbose=2 "$app"
    codesign -d -r- "$app"
    # The update zip and the disk image hold the same signed app; ditto keeps the bundle's links,
    # modes and attributes. The image also holds a link to Applications to drag it onto, and what
    # Finder lays its window out by; that names the volume, so -volname never changes.
    ditto -c -k --keepParent "$app" "YourTerms-$version-mac-arm64.zip"
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    ditto "$app" "$stage/YourTerms.app"
    ln -s /Applications "$stage/Applications"
    cp "$layout/DS_Store" "$stage/.DS_Store"
    mkdir "$stage/.background"
    cp "$layout/background.tiff" "$stage/.background/"
    hdiutil create -quiet -volname YourTerms -srcfolder "$stage" -format UDZO -ov "YourTerms-$version-arm64.dmg"

# Check the macOS disk image in apps/desktop/out: fail unless it holds the checked-in files its window is laid out by, and the app, started from it on a profile of its own, opens its window and reports the version in its package.json (docs/releasing.md#the-macos-app).
[macos]
desktop-mac-check:
    #!/usr/bin/env bash
    set -euo pipefail
    version=$(python3 -c 'import json; print(json.load(open("apps/desktop/package.json"))["version"])')
    dmg="apps/desktop/out/YourTerms-$version-arm64.dmg"
    mount=$(mktemp -d)
    profile=$(mktemp -d)
    pid=
    cleanup() {
        if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
        hdiutil detach -quiet -force "$mount" 2>/dev/null || true
        rm -rf "$profile"
    }
    trap cleanup EXIT
    hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mount" "$dmg"
    cmp apps/desktop/disk-image/DS_Store "$mount/.DS_Store"
    cmp apps/desktop/disk-image/background.tiff "$mount/.background/background.tiff"
    # Start the app as the image holds it, on a profile of its own, and ask Chromium's debugging
    # endpoint for its user agent, which carries the app's version, and for its window's page.
    codesign --verify --deep --strict "$mount/YourTerms.app"
    "$mount/YourTerms.app/Contents/MacOS/YourTerms" --user-data-dir="$profile" --remote-debugging-port=0 &
    pid=$!
    for _ in $(seq 60); do
        kill -0 "$pid" 2>/dev/null || { echo "desktop-mac-check: the app quit as it started" >&2; exit 1; }
        port=$(head -n 1 "$profile/DevToolsActivePort" 2>/dev/null || true)
        pages=$([ -z "$port" ] || curl -fsS --max-time 5 "http://127.0.0.1:$port/json/list" || true)
        if [[ $pages == *'/main_window/index.html"'* ]]; then
            [[ $(curl -fsS --max-time 5 "http://127.0.0.1:$port/json/version") == *" YourTerms/$version "* ]] ||
                { echo "desktop-mac-check: the app does not report version $version" >&2; exit 1; }
            echo "desktop-mac-check: $(basename "$dmg") opens its window and reports version $version"
            exit 0
        fi
        sleep 1
    done
    echo "desktop-mac-check: the app opened no window in 60 tries, a second apart" >&2
    exit 1

# Prove on an Apple silicon Mac, in CI, that the app updates itself with Electron's built-in updater: two versions signed as a release is, with a throwaway certificate, one updating to the other on the member's click (apps/desktop/e2e/mac-update.ts).
[macos]
desktop-mac-update:
    node apps/desktop/e2e/mac-update.ts

# Start the desktop app on a VNC virtual screen, for a machine without a display (docs/install.md#trying-the-app-over-vnc).
desktop-vnc:
    #!/usr/bin/env bash
    set -euo pipefail
    : "${YOURTERMS_VNC_INTERFACE:?set YOURTERMS_VNC_INTERFACE to the private address VNC may listen on (docs/install.md#trying-the-app-over-vnc)}"
    if ! pgrep -x Xvnc >/dev/null; then
        nohup Xvnc :1 -geometry 1600x1000 -depth 24 -SecurityTypes None -interface "$YOURTERMS_VNC_INTERFACE" -AlwaysShared >/dev/null 2>&1 &
        sleep 1
    fi
    if command -v openbox >/dev/null && ! pgrep -x openbox >/dev/null; then
        DISPLAY=:1 nohup openbox >/dev/null 2>&1 &
    fi
    if command -v websockify >/dev/null && ! pgrep -x websockify >/dev/null; then
        nohup websockify --web /usr/share/novnc 127.0.0.1:6080 "$YOURTERMS_VNC_INTERFACE:5901" >/dev/null 2>&1 &
    fi
    export DISPLAY=:1
    # Add files opens the desktop portal's file picker: without one, Electron's own picker returns
    # nothing for a file opened by a double-click or Enter (apps/desktop/README.md#files). The app
    # gets a D-Bus session of its own, so the portal it starts draws on :1 and ends with the app,
    # and the user's own session is left as it was.
    warning="desktop-vnc: warning: Add files attaches nothing on a double-click or Enter without the desktop portal (docs/install.md#trying-the-app-over-vnc)"
    # A private bus that cannot start leaves the app to start without one, with the warning.
    if ! command -v dbus-run-session >/dev/null || ! dbus-run-session -- true 2>/dev/null; then
        echo "$warning" >&2
        exec just desktop
    fi
    # Electron needs the portal's FileChooser at version 3 or later; an older one is warned about.
    exec dbus-run-session -- bash -c '
        version=$(dbus-send --session --print-reply --reply-timeout=5000 --dest=org.freedesktop.portal.Desktop \
            /org/freedesktop/portal/desktop org.freedesktop.DBus.Properties.Get \
            string:org.freedesktop.portal.FileChooser string:version 2>/dev/null | awk "/uint32/ {print \$NF}")
        [ "${version:-0}" -ge 3 ] || echo "$0" >&2
        exec just desktop' "$warning"

# Start this worktree's agent host in the foreground with the model keys that are set, restarting it on save. Linux only (apps/runner/README.md#the-stack).
up: pinned-node
    #!/usr/bin/env bash
    set -euo pipefail
    [ "$(uname)" = Linux ] || { echo "up: the agent host runs on Linux only" >&2; exit 1; }
    if ! systemctl is-active --quiet yourterms-agent-firewall.service; then
        echo "up: the agents' host firewall is not active, so their computers would reach this machine and its networks; apply it first (docs/install.md#host-firewall)" >&2
        exit 1
    fi
    # The host reads the machine's routes this way to pick its agents' networks.
    if ! ip -4 -j route show table all 2>/dev/null | {{ python }} -c 'import json, sys; json.load(sys.stdin)' 2>/dev/null; then
        echo "up: the ip command with JSON output is missing, which the host needs to pick its agents' networks; install iproute2 (docs/install.md#docker-and-gvisor)" >&2
        exit 1
    fi
    dir={{ quote(stack_dir) }}
    port="$dir/runner/port"
    if [ -s "$port" ] && (exec 3<>"/dev/tcp/127.0.0.1/$(cat "$port")") 2>/dev/null; then
        echo "up: this stack's port $(cat "$port") answers, so its host is running already" >&2
        exit 1
    fi
    export YOURTERMS_STACK={{ quote(stack) }} YOURTERMS_RUNNER_HOME="$dir/runner"
    echo "up: stack $YOURTERMS_STACK, data in $dir"
    # The image the stack's computers run, rebuilt from cache when nothing changed.
    just agent-image
    # Only our own source restarts it: plain --watch also follows node_modules, whose files pnpm
    # hard-links across worktrees, so an install in another worktree restarted this host. Each
    # start installs first when the lockfile changed, so a merge that adds a dependency restarts it.
    exec just with-model-keys node --watch-path=apps/runner/src --watch-path=apps/runner/prompts --watch-path=packages/protocol/src --import ./apps/runner/scripts/install-first.ts apps/runner/src/main.ts

# Build the agent host's release, apps/runner/out/yourterms-host-<version>-linux-x64.tar.gz, with its pinned and checked Node.js (docs/releasing.md#the-host).
host-release: pinned-node
    {{ python }} apps/runner/release/build.py

# The maintainer's promotion of a Latest release to Stable with his own key: shows it, signs it with his stable key from his SSH agent and marks it latest (docs/releasing.md#promotion-to-stable).
release-promote tag:
    {{ python }} scripts/release.py promote {{ quote(tag) }}

# The destructive reset: remove this worktree's stopped agent host's Docker objects (label yourterms.stack=<stack>) and delete .local/stack/, its chats included. Linux only.
down:
    #!/usr/bin/env bash
    set -euo pipefail
    [ "$(uname)" = Linux ] || { echo "down: the agent host runs on Linux only" >&2; exit 1; }
    dir={{ quote(stack_dir) }}
    port="$dir/runner/port"
    if [ -s "$port" ] && (exec 3<>"/dev/tcp/127.0.0.1/$(cat "$port")") 2>/dev/null; then
        echo "down: this stack's host answers on port $(cat "$port"); stop its \`just up\` first (Ctrl-C)" >&2
        exit 1
    fi
    just remove-stack {{ quote(stack) }}
    rm -rf "$dir"
    echo "down: stack {{ stack }} removed"

# Remove every Docker object labelled yourterms.stack=<stack>: its containers, networks, volumes and images.
[private]
remove-stack stack:
    #!/usr/bin/env bash
    set -euo pipefail
    label={{ quote("label=yourterms.stack=" + stack) }}
    docker ps -aq --filter "$label" | xargs -r docker rm -f >/dev/null
    docker network ls -q --filter "$label" | xargs -r docker network rm >/dev/null
    docker volume ls -q --filter "$label" | xargs -r docker volume rm -f >/dev/null
    docker image ls -q --filter "$label" | sort -u | xargs -r docker image rm -f >/dev/null

# Run a command with each model key that is set in the secret store in its variable (model_keys); with
# none set it runs without one, and the runner says that no model can run.
[private]
[positional-arguments]
with-model-keys *command:
    #!/usr/bin/env bash
    set -euo pipefail
    keys=()
    for key in {{ model_keys }}; do
        if just secret check "${key#*=}" >/dev/null 2>&1; then keys+=(--env "$key"); fi
    done
    if [ ${#keys[@]} -gt 0 ]; then exec just secret exec "${keys[@]}" -- "$@"; fi
    exec "$@"

# Stop unless `node` is the major version pinned in .nvmrc, the one the runner is built and tested on.
[private]
pinned-node:
    #!/usr/bin/env bash
    set -euo pipefail
    want="$(cut -d. -f1 .nvmrc)"
    if [ "$(node -p 'process.versions.node.split(".")[0]')" != "$want" ]; then
        echo "node $(node --version) is first on PATH, but the runner needs Node $want (.nvmrc): put it first, such as with \`nvm use\` or \`fnm use\` in the repository (docs/install.md#tools)" >&2
        exit 1
    fi

# Secrets without seeing them (tools/secret/README.md): `just secret check [<name>...]`, `just secret exec --env VAR=<name> -- <command>`.
[no-cd]
[positional-arguments]
secret *args:
    @{{ python }} {{ quote(justfile_directory() / "tools/secret/secret.py") }} "$@"

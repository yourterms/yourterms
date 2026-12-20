# YourTerms

YourTerms is an AI assistant for small offices. It is made of a desktop app ([`apps/desktop`](apps/desktop/README.md)) where people work with their agents, and an agent host ([`apps/runner`](apps/runner/README.md)) that runs the agents and gives each one an isolated computer of its own. The two speak the protocol in [`packages/protocol`](packages/protocol/README.md).

Releases are on this repository's [GitHub Releases](https://github.com/yourterms/yourterms/releases), made as [releasing](docs/releasing.md) describes. To use YourTerms, install a release as below; the member docs in [help/](help/README.md) say how to install, update and use it. To work on YourTerms, build it from source as [Build and run](#build-and-run) says.

## Install

YourTerms has two parts: the **agent host**, which runs your agents on a Linux machine that stays on, and the **app**, which everyone installs on their Windows PC or Mac.

**The agent host** needs Linux on x64 with systemd, Docker with gVisor and Tailscale ([what the machine needs first](help/installing.md#what-the-machine-needs-first)). On that machine, as your user rather than as root, run:

```sh
curl -fsSL https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh | sh
```

That installs from the Stable channel, the releases the maintainer has promoted. To follow Latest instead, which gets every release as soon as it is published, put `YOURTERMS_CHANNEL=latest` before `sh`. If no release has been promoted to Stable, the plain command installs nothing, says so and shows that form. The command checks that the machine has the commands the agent host needs, finds the newest release of the channel, checks its signature and the download, and only then asks for `sudo` and installs it. It ends by printing the address to enter in the app. [Installing the agent host](help/installing.md#install-it) has the whole story.

**The app:** from the newest release on the [releases page](https://github.com/yourterms/yourterms/releases), download `YourTerms-Setup-<version>-x64.exe` on Windows, or `YourTerms-<version>-arm64.dmg` on a Mac with Apple silicon. Neither carries a Microsoft or Apple developer certificate yet, so the first start asks you to confirm it. On Windows, SmartScreen says "Windows protected your PC": choose **More info**, then **Run anyway**; Smart App Control or a work policy can block it outright ([the app on Windows](help/installing.md#the-app-on-windows)). On a Mac, macOS blocks the first open: allow it in System Settings › Privacy & Security with **Open Anyway** ([the app on a Mac](help/installing.md#the-app-on-a-mac)).

**Updates:** the agent host updates when you run the command again, or `sudo yourterms-host-update`. Updating it each night is your choice: the command prints the one line that turns it on, `sudo systemctl enable --now yourterms-host-update.timer`. Either way it backs up its data first and tries to go back if the new release does not start ([how an update ends](help/updating.md#with-the-update-command)). The Windows app updates itself once you agree; on a Mac, install the newer disk image. [Updating](help/updating.md) says how, and how to change the channel.

**Removing the agent host:** [the steps](help/installing.md#removing-the-agent-host), which keep your data unless you delete it too.

## Licence

YourTerms is under the [Elastic License 2.0](LICENSE). You may use, change and self-host it; you may not "provide the software to third parties as a hosted or managed service, where the service provides users with access to any substantial set of the features or functionality of the software".

## Build and run

What a machine needs, and why, is in [docs/install.md](docs/install.md).

**1. Set up the clone**, on Linux, macOS or Windows (from Git Bash), after installing the [tools](docs/install.md#tools):

```sh
just setup                        # git hooks, the generated agent files and the TypeScript tools as locked
```

**2. Start the agent host**, on Linux only. Once per machine it needs the steps of [agent host](docs/install.md#agent-host), each with `sudo`: Docker with gVisor and the host firewall that keeps the agents' computers off the machine and its network. It also needs a model: `just up` passes every model key that is set, and one is enough, such as `openai/api_key` for OpenAI's API; the keys and their secret names are in [configuration](apps/runner/README.md#configuration). Write the key's file by hand as [adding a secret](tools/secret/README.md#adding-a-secret) shows, or enter the key in the app's Settings › Models once it is connected. Without a key the host still starts and listens, says that no model can run, and makes its first agent once it has a model it can give one, at a start or when a key is saved ([`primary`](packages/protocol/README.md#agents)).

The host listens on loopback. If the desktop app is to run on another machine, give the host its private address first, as [its address](docs/install.md#its-address) says, because the host asks for no sign-in and refuses a public address. Then:

```sh
just secret check    # lists the keys in place
just up              # runs in the foreground
```

Leave it running and wait for its line `host listening on <address>:<port>, …`.

**3. Start the desktop app.** On the same Linux machine, after its one-time [Linux steps](docs/install.md#linux), run it in another terminal of the same clone:

```sh
just desktop
```

On macOS, Windows or another Linux machine, follow [a laptop on the agent host](docs/install.md#a-laptop-on-the-agent-host) instead.

`just check` runs the checks, `just test` the tests and `just --list` shows every command.

## Reporting

Report bugs and problems as GitHub issues: fill in the Markdown source of the [bug template](.github/ISSUE_TEMPLATE/bug_report.md) below its `---` header, following its comments (they say when to file nothing and what to leave out), and file it as the body, with a title that names the problem (`gh issue create -R yourterms/yourterms --title "<the problem>" --body-file <the filled template>`). Bring ideas and questions to Discussions. Report a vulnerability privately as [SECURITY.md](SECURITY.md) says, never in an issue.

## Contributions

We are not accepting outside pull requests yet. Issues and Discussions are welcome.

## For developers and their agents

Most of the work here is done by AI agents. [AGENTS.md](AGENTS.md) holds the rules every agent follows, [docs/](docs/README.md) how this repository works, and [docs/layout.md](docs/layout.md) what each folder holds. Every change reaches `main` through a pull request that passes the one required check, `ci-ok` (green only when every check and test of the [fast tier](docs/testing.md#tiers-and-time-limits) passes), and is reviewed by a fresh `pr-reviewer` agent against [docs/reviewing.md](docs/reviewing.md).

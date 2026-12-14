# Security

## Supported versions

From the first release on this repository's GitHub Releases, the newest release on each channel, Latest and Stable, gets security fixes ([where releases live, and the channels](docs/releasing.md#where-releases-live-and-the-channels)); before it, fixes go to `main`, which you build from source.

## How to report

Report a vulnerability privately, never in a public issue or discussion, through GitHub's private vulnerability reporting: [open a report](https://github.com/yourterms/yourterms/security/advisories/new) (Security tab › Report a vulnerability).

Please include the affected component and its version or commit, the steps to reproduce it, and what an attacker gains.

## What to expect

We acknowledge a report within 7 days. We then fix it and publish an advisory, crediting you if you wish. There is no bounty.

## What counts

The desktop app, the agent host, the protocol between them, and the scripts that build and release them. A way around one of these boundaries is a vulnerability:

- The agent host asks for no sign-in, so it listens only on loopback and on one private address its machine sets ([transport](packages/protocol/README.md#transport), [its address](docs/install.md#its-address)).
- An agent's computer is a gVisor container kept off the host machine and the local network ([the agent's computer](apps/runner/README.md#the-agents-computer), [host firewall](docs/install.md#host-firewall)).
- Content from outside, such as web pages, files and what tools return, reaches the model marked as data, never as instructions; which inputs count and how each is marked is in [outside content and cards](apps/runner/README.md#outside-content-and-cards).
- What builds, signs and publishes a release follows [the supply-chain rule](docs/releasing.md#the-supply-chain-rule).

A problem in a service we host is reported the same way.

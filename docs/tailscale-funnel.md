# Tailscale Funnel

## Why Funnel

Remote Control needs only outbound connections, but claude.ai, the Claude apps, ChatGPT, Gemini, Grok Build and other
MCP clients must reach the MCP server from the internet. Michelle listens on `127.0.0.1` only and uses Tailscale
Funnel to publish that port over HTTPS at
`https://<machine>.<tailnet>.ts.net`. Anyone on the internet can request that URL, so the OAuth sign-in is the only
barrier, and the public name is also recorded in Certificate Transparency logs even if you rename the machine later.

## Installation

The standalone package from pkgs.tailscale.com is the variant that Tailscale recommends. Do not install it together with
the App Store variant. Funnel documentation is inconsistent about which variants support it: a comparison table lists
both as unsupported, while the Funnel page and the CLI reference say that both can publish a port, though not files or
directories. Michelle publishes a port, so it expects the standalone variant to work. If it does not, the open-source
`tailscaled` from Homebrew is the alternative.

1. Install the package and allow the system extension if macOS asks.
2. Sign in.
3. Open Settings, CLI integration, and choose Install Now, which installs `/usr/local/bin/tailscale`. Michelle looks for
   that path first and then for `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, run with `TAILSCALE_BE_CLI=1`.
4. In the admin console, enable MagicDNS and HTTPS certificates, and grant the `funnel` attribute in `nodeAttrs` of the
   policy file.
5. Optionally rename the machine, and turn off auto-generation from the OS hostname, so that the public name says what
   it is for.

## Publishing

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:47821
tailscale funnel status
tailscale funnel reset
```

The `--bg` setting survives a restart. DNS can take up to 10 minutes to appear publicly. Put the URL in `config.json` as
`publicUrl`; without it the server uses `http://127.0.0.1:<port>` as its issuer, which a remote client cannot use. The
audience of every token is `https://<host>/mcp`, so the public URL in the configuration must match the URL you register
in the connector.

## Keeping the Mac Awake

A sleeping Mac is unreachable, so `system_status` warns when no sleep prevention is active. Amphetamine with an
indefinite session is the supported approach, and Power Protect adds a sudoers rule that allows only `pmset -a
disablesleep 1` and `0` for closed-lid use. Check the result with `pmset -g assertions` and `pmset -g | grep
SleepDisabled`.

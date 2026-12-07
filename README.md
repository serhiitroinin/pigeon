# pigeon

A terminal CLI for email — manage multiple **Gmail** and **Fastmail** accounts from your
shell. Gmail via the REST API (OAuth2), Fastmail via JMAP.

The name is the carrier pigeon. This is an unofficial third-party CLI.

## Install

```sh
brew install serhiitroinin/tap/pigeon
```

Or run from source with [Bun](https://bun.sh) ≥ 1.3.9 (for the native `Bun.secrets` keychain API):

```sh
bun install
bun run src/cli.ts --help
```

## Setup

Accounts live in `~/.config/pigeon/accounts.json`. Register them, then authenticate:

```sh
pigeon accounts add s4t you@gmail.com google
pigeon accounts add fm you@fastmail.com fastmail

# Gmail: one-time OAuth2 app credentials, then per-account login
pigeon auth-setup <client-id> <redirect-uri>
pigeon auth-login s4t

# Fastmail: API token (Settings → Privacy & Security → Manage API tokens)
pigeon auth-login fm

pigeon accounts            # list accounts + auth status
```

Credentials are stored in the macOS Keychain (services: `pigeon`, `pigeon-<alias>`).

## Usage

```sh
pigeon overview                       # unread counts across all accounts
pigeon list s4t --unread              # unread inbox for an account
pigeon list all --size 5              # 5 most recent per account
pigeon read s4t <id>                  # read a full message
pigeon search all "from:github.com"   # search across accounts
pigeon archive s4t <id>               # archive
pigeon flag ae <id>                   # star/flag
pigeon trash s4t <id>                 # move to trash
```

## Google Chat

Google Workspace accounts can also read and post in Google Chat. Chat uses the same
OAuth client as Gmail but keeps its own tokens (`pigeon-chat-<alias>`), so authorizing
Chat never touches your Gmail login.

One-time setup in the Google Cloud project that owns the OAuth client:

1. Enable the **Google Chat API** (and optionally the **People API**, a fallback for sender names the Chat API omits).
2. In Google Chat API → **Configuration**, set an app name, avatar URL and description.
   Leave the interactive features off. The Chat API rejects user-auth calls until a
   Chat app is configured.

```sh
pigeon chat login ae                          # browser consent for Chat scopes
pigeon chat overview                          # spaces with unread messages
pigeon chat spaces ae --type dm               # list DMs (also: space, group)
pigeon chat read ae "Team Standup"            # recent messages, by space name
pigeon chat read ae colleague@company.com     # a DM, by the other person's email
pigeon chat send ae "Team Standup" "Running 5 min late"
pigeon chat send ae <space-id> "On it" --thread <thread-id>
```

Personal `@gmail.com` accounts can't use the Chat API.

## License

MIT

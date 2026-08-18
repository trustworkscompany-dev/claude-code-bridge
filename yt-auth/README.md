# yt-auth

A command line tool that manages YouTube Data API v3 OAuth credentials for
several channels at once. Authorize each channel once, give it a short alias,
and every script on the machine can then ask for a ready-to-use credential by
that alias.

- Loopback OAuth via `InstalledAppFlow.run_local_server`, not the retired
  out-of-band copy/paste flow.
- Each alias is bound to a verified channel: right after consent, yt-auth calls
  `channels.list(mine=true)` and stores the real channel ID and title, so an
  alias can never quietly point at the wrong account.
- Refresh tokens live in a Fernet-encrypted file whose key is held by the OS
  keyring.
- Tokens, refresh tokens, and client secrets are never printed or logged.

## Install

```sh
cd yt-auth
python3 -m venv .venv
.venv/bin/pip install -e .
```

Requires Python 3.11 or newer. `yt-auth` lands on your PATH inside the venv.

## Quick start

```sh
export YT_AUTH_CLIENT_SECRET=~/.yt-auth/client_secret.json

yt-auth add acc-main        # opens a browser, stores the refresh token
yt-auth add brand-channel
yt-auth list
yt-auth test acc-main
yt-auth refresh --all
yt-auth remove brand-channel
```

From another script:

```python
from yt_auth import get_credentials
from googleapiclient.discovery import build

creds = get_credentials("acc-main")   # refreshes automatically if needed
youtube = build("youtube", "v3", credentials=creds)
```

`get_credentials` returns a `google.oauth2.credentials.Credentials`. If the
stored access token is expired or close to expiring, it mints a new one from
the refresh token and writes the result back to the store before returning. It
raises `UnknownAlias` for an unknown alias and `AuthError` when Google refuses
the refresh.

## Google Cloud setup

You need a Google Cloud project, the YouTube Data API turned on, and a
Desktop-app OAuth client. This takes about five minutes and only has to be done
once, even if you manage a dozen channels.

### 1. Create a project

Open the [Google Cloud console](https://console.cloud.google.com/), click the
project picker in the top bar, and create a new project. Anything memorable
works as a name.

### 2. Enable the YouTube Data API v3

Go to **APIs and services > Library**, search for **YouTube Data API v3**, open
it, and click **Enable**. Without this step every call comes back with
`accessNotConfigured`.

### 3. Configure the OAuth consent screen

Go to **APIs and services > OAuth consent screen**.

- User type: **External**, unless every channel you manage belongs to the same
  Google Workspace organization, in which case **Internal** is simpler and skips
  verification entirely.
- Fill in the app name, a support email, and a developer contact email.
- Add the scopes you plan to request:
  - `https://www.googleapis.com/auth/youtube.upload`
  - `https://www.googleapis.com/auth/youtube.readonly`
  - `https://www.googleapis.com/auth/youtube`
- Add every Google account that owns a channel you want to manage as a **test
  user**, so consent works before the app is published.

### 4. Publish the consent screen to production

This step is the one that catches people out. While the consent screen is in
**Testing**, Google expires every refresh token after **7 days**, so every alias
breaks once a week and `yt-auth list` starts showing `needs reauth`.

On the OAuth consent screen page, click **Publish app** and move the publishing
status to **In production**. Refresh tokens then stay valid indefinitely, and
you only lose one if the user revokes access, changes their password in some
cases, the token goes unused for six months, or you exceed the limit of 100
live refresh tokens per client and account.

You will see a warning about verification. Verification is only required for
sensitive or restricted scopes when the app faces users you do not control.
For a personal tool used by accounts you own, publishing without verification is
fine: the accounts see an unverified-app interstitial where you click
**Advanced** and then **Go to (app name)**, and refresh tokens no longer expire
after 7 days. If you do plan to distribute this to other people, submit for
verification, because YouTube scopes are sensitive.

### 5. Create a Desktop-app OAuth client

Go to **APIs and services > Credentials > Create credentials > OAuth client ID**
and pick **Desktop app** as the application type. Download the JSON and save it
somewhere readable only by you:

```sh
mkdir -p ~/.yt-auth
mv ~/Downloads/client_secret_*.json ~/.yt-auth/client_secret.json
chmod 600 ~/.yt-auth/client_secret.json
```

Desktop-app clients are what allow `http://127.0.0.1:<port>` redirects, which is
exactly what the loopback flow needs. Do not create a **Web application** client
for this, and do not use the out-of-band `urn:ietf:wg:oauth:2.0:oob` redirect,
which Google shut off in 2022.

### 6. Point yt-auth at the client secret

Either set the environment variable:

```sh
export YT_AUTH_CLIENT_SECRET=~/.yt-auth/client_secret.json
```

or write `~/.yt-auth/config.toml` (see `config.example.toml` in this directory):

```toml
client_secret = "~/.yt-auth/client_secret.json"
scopes = ["upload", "readonly", "youtube"]
```

Run `yt-auth info` to confirm what got picked up.

## Commands

### `yt-auth add <alias>`

Runs the loopback installed-app flow: starts a local redirect listener on a free
port, opens your browser at the Google consent screen, captures the redirect,
and exchanges the code for tokens. It requests `access_type=offline` and
`prompt=consent`, which is what makes Google hand back a refresh token.

After consent it calls `channels.list(mine=true)` and stores the resulting
channel ID and title alongside the tokens, so the alias is bound to a verified
channel rather than to whatever account happened to be signed in.

```sh
yt-auth add acc-main
yt-auth add acc-main --force        # replace an existing alias
yt-auth add acc-main --port 8765    # pin the loopback port
yt-auth add acc-main --no-browser   # print the URL instead of opening a browser
```

Sign in as the Google account that owns the channel. If the account manages
several Brand Account channels, Google shows a channel picker: choose the right
one, then check the stored title in the command output.

### `yt-auth list`

Shows every alias with its channel title, channel ID, token status, and how long
the current access token has left. Status is one of:

| Status | Meaning |
| --- | --- |
| `valid` | The stored access token is still good. |
| `expired` | The access token has lapsed. A refresh will fix it, and `get_credentials` does that on its own. |
| `needs reauth` | The refresh token is gone or was rejected. Run `yt-auth add <alias> --force`. |

`yt-auth list --json` emits the same information as JSON, without any secrets.

### `yt-auth refresh <alias>` and `yt-auth refresh --all`

Silently mints new access tokens from the stored refresh tokens. Nothing is
printed except one result line per alias. Failures are reported with Google's
own error label, and a `invalid_grant` or `unauthorized_client` failure also
marks the record so `yt-auth list` keeps showing `needs reauth` afterwards. The
exit code is 1 if any alias failed.

```sh
yt-auth refresh acc-main
yt-auth refresh --all
yt-auth refresh --all --force    # refresh even tokens that are still valid
```

Refreshing does not consume YouTube API quota. It hits the OAuth token endpoint,
not the Data API.

### `yt-auth test <alias>`

Makes one authenticated `channels.list(mine=true)` call, the cheapest call in
the API at 1 quota unit, and prints the channel it resolved to. If the channel
was renamed since it was added, the stored title is updated.

### `yt-auth remove <alias>`

Deletes the alias from the local store. This does not revoke the grant on
Google's side. To do that as well, visit
<https://myaccount.google.com/permissions> and remove the app.

### `yt-auth info`

Prints the resolved home directory, config path, credential file, client secret
path, keyring service, and scopes. Useful when a setting is not taking effect.

## Storage and security

- Credentials live at `~/.yt-auth/credentials.enc`, a Fernet-encrypted JSON blob
  written 0600 in a 0700 directory, replaced atomically on every write.
- The Fernet key is stored in the OS keyring (Keychain on macOS, Credential
  Manager on Windows, Secret Service on Linux) under the service name `yt-auth`
  and the username `credential-store-key`. Copying `credentials.enc` to another
  machine is useless without that key.
- On a headless box with no keyring backend, set `allow_keyfile = true` (or
  `YT_AUTH_ALLOW_KEYFILE=1`) to fall back to a 0600 key file at
  `~/.yt-auth/store.key`. This is weaker, because the key then sits next to the
  data it protects. Prefer a real keyring backend where you can.
- Nothing in the CLI ever prints a token, a refresh token, or a client secret.
  Error text from Google is flattened to its error label and description, and
  the tests assert that token material does not appear in error messages.

### Environment variables

| Variable | Effect |
| --- | --- |
| `YT_AUTH_HOME` | Base directory. Default `~/.yt-auth`. |
| `YT_AUTH_CLIENT_SECRET` | Path to `client_secret.json`. |
| `YT_AUTH_SCOPES` | Comma or space separated scopes, short names allowed. |
| `YT_AUTH_KEYRING_SERVICE` | Keyring service name holding the Fernet key. |
| `YT_AUTH_ALLOW_KEYFILE` | Set to `1` to allow the key file fallback. |

## Quota notes

The YouTube Data API bills in quota units, not requests, against a default of
**10,000 units per day per project**. The quota resets at midnight Pacific time
and is shared by every alias in this tool, because they all use one Cloud
project.

| Operation | Cost |
| --- | --- |
| `videos.insert` (an upload) | **1,600 units** |
| `search.list` | 100 units |
| Most write calls (`playlists.insert`, `playlistItems.insert`, `videos.update`) | 50 units |
| Most read calls (`channels.list`, `videos.list`, `playlists.list`) | 1 unit |

So the default quota is about **6 uploads per day** across all channels, and
`yt-auth test` costs 1 unit, which is why it is safe to run often. Note the cost
is per project, not per channel: managing ten channels from one Cloud project
does not give you ten quotas.

If you need more, request a quota increase through the **YouTube API Services
Audit and Quota Extension** form. Approval takes weeks and requires a working
app to demonstrate. Watch usage under **APIs and services > YouTube Data API v3
> Quotas** in the Cloud console. Exceeding it returns `quotaExceeded` and the
only cure is waiting for the reset.

Also worth knowing: uploads from an unverified project are silently locked to
private visibility regardless of the `status.privacyStatus` you send. That is
the audit process again, not a quota limit, but it surprises people who
successfully upload and then cannot find their video.

## Troubleshooting

**`needs reauth` a week after setup.** The consent screen is still in Testing.
Publish it to production (step 4) and run `yt-auth add <alias> --force`.

**`Google did not return a refresh token`.** The account already has a live
grant for this client and Google declined to issue a second one. Revoke the app
at <https://myaccount.google.com/permissions> and run `yt-auth add` again.

**`redirect_uri_mismatch`.** The OAuth client is not a Desktop app. Create a
Desktop-app client and repoint `YT_AUTH_CLIENT_SECRET` at it.

**`accessNotConfigured`.** YouTube Data API v3 is not enabled on the project.

**The browser cannot reach the loopback listener.** Use
`yt-auth add <alias> --port 8765` to pin a port your firewall allows, or run
`--no-browser` and open the printed URL yourself.

**`the authorized Google account has no YouTube channel`.** Either the account
genuinely has no channel, or you granted only `youtube.upload`, which cannot
read channel details. Include `readonly` or `youtube` in your scopes.

**`cannot decrypt ~/.yt-auth/credentials.enc`.** The keyring entry is missing,
which happens after a fresh OS install or when the keyring service name changed.
There is no recovery: delete `credentials.enc` and re-add the aliases.

## Development

```sh
.venv/bin/pip install -e ".[dev]"
.venv/bin/python -m pytest -q
```

The suite covers the encrypted store (round trip, file permissions, wrong key,
corrupt file, status transitions, keyring and key file handling), the refresh
path (skip when valid, force, persistence, refresh token rotation,
`invalid_grant` versus transient failure, no secrets in error text), config
resolution, and the CLI. Every Google interaction is mocked: a fake token
endpoint stands in for `oauth2.googleapis.com` and a fake discovery service
stands in for the API client, so no test touches the network or a real keyring.

## Layout

```
src/yt_auth/
  config.py    settings from environment and config.toml
  store.py     Fernet-encrypted record store, keyring key handling
  oauth.py     loopback consent flow, credential conversion, refresh
  api.py       the one YouTube Data API call yt-auth makes
  manager.py   shared logic behind the CLI and get_credentials
  cli.py       the click command line
```

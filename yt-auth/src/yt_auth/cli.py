"""The yt-auth command line interface.

Nothing in this module ever prints a token, a refresh token, or a client
secret. Only aliases, channel identity, timestamps, and error labels are shown.
"""

from __future__ import annotations

import json as jsonlib
import sys

import click

from . import __version__
from .api import ApiError
from .config import ConfigError, load_config
from .manager import (
    UnknownAlias,
    add_channel,
    open_store,
    refresh_record,
    require_record,
    check_channel,
)
from .oauth import AuthError
from .store import StoreError, from_iso, utcnow

STATUS_COLORS = {"valid": "green", "expired": "yellow", "needs reauth": "red"}


def fail(message: str) -> None:
    click.secho(f"error: {message}", fg="red", err=True)
    sys.exit(1)


def humanize_expiry(record) -> str:
    expiry = from_iso(record.expiry)
    if expiry is None:
        return "-"
    delta = (expiry - utcnow()).total_seconds()
    if delta <= 0:
        return "expired"
    minutes = int(delta // 60)
    if minutes < 60:
        return f"in {minutes}m"
    return f"in {minutes // 60}h{minutes % 60:02d}m"


@click.group(context_settings={"help_option_names": ["-h", "--help"]})
@click.version_option(__version__, prog_name="yt-auth")
@click.pass_context
def main(ctx: click.Context) -> None:
    """Manage YouTube Data API v3 OAuth credentials across multiple channels."""
    try:
        ctx.obj = load_config()
    except ConfigError as exc:
        fail(str(exc))


@main.command("add")
@click.argument("alias")
@click.option("--port", default=0, show_default="random free port",
              help="Local loopback port for the OAuth redirect listener.")
@click.option("--no-browser", is_flag=True,
              help="Print the consent URL instead of opening a browser.")
@click.option("--force", is_flag=True, help="Overwrite an existing alias.")
@click.pass_obj
def cmd_add(config, alias, port, no_browser, force):
    """Authorize a channel and store its refresh token under ALIAS."""
    store = open_store(config)
    try:
        if not force and store.get(alias) is not None:
            fail(f"alias {alias!r} already exists. Use --force to replace it.")

        click.echo(f"Authorizing {alias} with scopes:")
        for scope in config.scopes:
            click.echo(f"  {scope}")

        record = add_channel(
            alias,
            config=config,
            store=store,
            port=port,
            open_browser=not no_browser,
        )
    except (AuthError, ApiError, ConfigError, StoreError) as exc:
        fail(str(exc))

    click.secho(f"stored {alias}", fg="green")
    click.echo(f"  channel: {record.channel_title}")
    click.echo(f"  id:      {record.channel_id}")
    click.echo(f"  file:    {store.path}")


@main.command("list")
@click.option("--json", "as_json", is_flag=True, help="Emit machine readable JSON.")
@click.pass_obj
def cmd_list(config, as_json):
    """Show every stored alias with its channel and token status."""
    store = open_store(config)
    try:
        records = store.load()
    except StoreError as exc:
        fail(str(exc))

    if as_json:
        click.echo(jsonlib.dumps(
            [
                {
                    "alias": rec.alias,
                    "channel_title": rec.channel_title,
                    "channel_id": rec.channel_id,
                    "status": rec.status(),
                    "expiry": rec.expiry,
                    "scopes": rec.scopes,
                    "last_error": rec.last_error,
                }
                for rec in records.values()
            ],
            indent=2,
        ))
        return

    if not records:
        click.echo("no channels stored. Run `yt-auth add <alias>` to add one.")
        return

    rows = [
        (
            rec.alias,
            rec.channel_title or "-",
            rec.channel_id or "-",
            rec.status(),
            humanize_expiry(rec),
        )
        for rec in records.values()
    ]
    headers = ("ALIAS", "CHANNEL", "CHANNEL ID", "STATUS", "ACCESS TOKEN")
    widths = [
        max(len(headers[i]), max(len(row[i]) for row in rows)) for i in range(len(headers))
    ]

    click.secho("  ".join(h.ljust(widths[i]) for i, h in enumerate(headers)), bold=True)
    for row, rec in zip(rows, records.values()):
        cells = [row[i].ljust(widths[i]) for i in range(len(headers))]
        cells[3] = click.style(cells[3], fg=STATUS_COLORS.get(row[3]))
        click.echo("  ".join(cells))
        if rec.last_error:
            click.secho(f"    last error: {rec.last_error}", fg="red")


@main.command("refresh")
@click.argument("alias", required=False)
@click.option("--all", "refresh_all", is_flag=True, help="Refresh every stored alias.")
@click.option("--force", is_flag=True,
              help="Refresh even when the current access token is still valid.")
@click.pass_obj
def cmd_refresh(config, alias, refresh_all, force):
    """Mint new access tokens from the stored refresh tokens."""
    if bool(alias) == bool(refresh_all):
        fail("give exactly one of ALIAS or --all")

    store = open_store(config)
    try:
        records = store.load()
    except StoreError as exc:
        fail(str(exc))

    if refresh_all:
        targets = list(records.values())
        if not targets:
            click.echo("no channels stored.")
            return
    else:
        if alias not in records:
            fail(f"no stored credential for alias {alias!r}")
        targets = [records[alias]]

    failures = 0
    for record in targets:
        try:
            refresh_record(store, record, force=force)
        except (AuthError, StoreError) as exc:
            failures += 1
            click.secho(f"{record.alias}: failed: {exc}", fg="red")
            if record.needs_reauth:
                click.echo(f"    run `yt-auth add {record.alias} --force` to reauthorize")
            continue
        click.secho(f"{record.alias}: ok ({humanize_expiry(record)})", fg="green")

    if failures:
        click.echo(f"{failures} of {len(targets)} failed", err=True)
        sys.exit(1)


@main.command("test")
@click.argument("alias")
@click.pass_obj
def cmd_test(config, alias):
    """Make one cheap authenticated call to confirm ALIAS still works."""
    store = open_store(config)
    try:
        channel = check_channel(store, alias)
    except UnknownAlias as exc:
        fail(str(exc))
    except (AuthError, ApiError, StoreError) as exc:
        fail(str(exc))

    click.secho(f"{alias}: ok", fg="green")
    click.echo(f"  channel: {channel['title']}")
    click.echo(f"  id:      {channel['id']}")
    click.echo("  cost:    1 quota unit (channels.list)")
    if channel.get("renamed"):
        click.secho("  note:    stored channel details were out of date and were updated",
                    fg="yellow")


@main.command("remove")
@click.argument("alias")
@click.option("--yes", is_flag=True, help="Skip the confirmation prompt.")
@click.pass_obj
def cmd_remove(config, alias, yes):
    """Delete ALIAS from the credential store."""
    store = open_store(config)
    try:
        record = require_record(store, alias)
    except UnknownAlias as exc:
        fail(str(exc))
    except StoreError as exc:
        fail(str(exc))

    label = record.channel_title or "unknown channel"
    if not yes:
        click.confirm(f"Remove {alias} ({label})?", abort=True)

    store.remove(alias)
    click.secho(f"removed {alias}", fg="green")
    click.echo("  the Google grant itself still exists. Revoke it at "
               "https://myaccount.google.com/permissions if you want it gone.")


@main.command("info")
@click.pass_obj
def cmd_info(config):
    """Show the resolved paths and scopes yt-auth is using."""
    store = open_store(config)
    click.echo(f"home:          {config.home}")
    click.echo(f"config file:   {config.config_path}"
               f"{'' if config.config_path.is_file() else ' (not present)'}")
    click.echo(f"credentials:   {store.path}"
               f"{'' if store.exists() else ' (not present)'}")
    click.echo(f"client secret: {config.client_secret_path or '(not configured)'}")
    click.echo(f"keyring:       service {config.keyring_service!r}")
    click.echo("scopes:")
    for scope in config.scopes:
        click.echo(f"  {scope}")


if __name__ == "__main__":  # pragma: no cover
    main()

"""The shared layer between the CLI and the importable API."""

from __future__ import annotations

from .api import ApiError, fetch_channel
from .config import Config, load_config
from .oauth import (
    AuthError,
    credentials_from_record,
    is_permanent_failure,
    record_from_credentials,
    run_installed_app_flow,
    refresh_credentials,
    update_record_from_credentials,
)
from .store import ChannelRecord, StoreError, TokenStore, to_iso, utcnow


class UnknownAlias(KeyError):
    """Raised when an alias is not present in the credential store."""

    def __init__(self, alias: str):
        super().__init__(alias)
        self.alias = alias

    def __str__(self) -> str:
        return f"no stored credential for alias {self.alias!r}"


def open_store(config: Config | None = None) -> TokenStore:
    return TokenStore(config or load_config())


def require_record(store: TokenStore, alias: str) -> ChannelRecord:
    record = store.get(alias)
    if record is None:
        raise UnknownAlias(alias)
    return record


def mark_failure(store: TokenStore, record: ChannelRecord, message: str) -> None:
    """Persist why a credential failed so `list` can report it later."""
    record.last_error = message
    record.needs_reauth = is_permanent_failure(message)
    record.updated_at = to_iso(utcnow())
    store.put(record)


def refresh_record(
    store: TokenStore,
    record: ChannelRecord,
    request=None,
    force: bool = False,
):
    """Return live credentials for a record, refreshing and persisting if needed.

    Raises AuthError when Google refuses the refresh. The failure reason is
    written back to the record so `yt-auth list` can show it.
    """
    credentials = credentials_from_record(record)
    if not force and not record.is_expired():
        return credentials

    try:
        refresh_credentials(credentials, request=request)
    except AuthError as exc:
        mark_failure(store, record, str(exc))
        raise

    update_record_from_credentials(record, credentials)
    store.put(record)
    return credentials


def add_channel(
    alias: str,
    config: Config | None = None,
    store: TokenStore | None = None,
    port: int = 0,
    open_browser: bool = True,
    flow_factory=None,
    build_service=None,
) -> ChannelRecord:
    """Run the consent flow, verify the channel, and store the result."""
    config = config or load_config()
    store = store or TokenStore(config)

    credentials = run_installed_app_flow(
        config, port=port, open_browser=open_browser, flow_factory=flow_factory
    )
    if not getattr(credentials, "refresh_token", None):
        raise AuthError(
            "Google did not return a refresh token. Revoke yt-auth at "
            "https://myaccount.google.com/permissions and run `yt-auth add` again."
        )

    record = record_from_credentials(alias, credentials)
    channel = fetch_channel(credentials, build_service=build_service)
    record.channel_id = channel["id"]
    record.channel_title = channel["title"]
    store.put(record)
    return record


def check_channel(
    store: TokenStore,
    alias: str,
    request=None,
    build_service=None,
) -> dict:
    """Make one cheap authenticated call and return the channel it resolved to."""
    record = require_record(store, alias)
    credentials = refresh_record(store, record, request=request)
    channel = fetch_channel(credentials, build_service=build_service)

    # Keep the stored title in step with reality; channels get renamed.
    changed = (
        channel["id"] != record.channel_id or channel["title"] != record.channel_title
    )
    if changed:
        record.channel_id = channel["id"]
        record.channel_title = channel["title"]
        store.put(record)
    channel["renamed"] = changed
    return channel


def get_credentials(alias: str, config: Config | None = None, request=None):
    """Return ready-to-use Credentials for an alias, refreshing if needed.

    This is the entry point other scripts import:

        from yt_auth import get_credentials
        creds = get_credentials("acc-main")
    """
    store = open_store(config)
    record = require_record(store, alias)
    return refresh_record(store, record, request=request)


__all__ = [
    "ApiError",
    "AuthError",
    "StoreError",
    "UnknownAlias",
    "add_channel",
    "get_credentials",
    "mark_failure",
    "open_store",
    "refresh_record",
    "require_record",
    "check_channel",
]

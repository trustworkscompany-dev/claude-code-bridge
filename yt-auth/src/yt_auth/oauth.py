"""OAuth flow and credential conversion helpers.

Google libraries are imported inside the functions that need them so the token
store and the CLI plumbing stay importable (and testable) without them.
"""

from __future__ import annotations

from datetime import timezone

from .config import Config
from .store import ChannelRecord, from_iso, to_iso, utcnow


class AuthError(RuntimeError):
    """Raised when a credential cannot be obtained or refreshed."""


def credentials_from_record(record: ChannelRecord):
    """Rebuild a google.oauth2.credentials.Credentials from a stored record."""
    from google.oauth2.credentials import Credentials

    if not record.refresh_token:
        raise AuthError(
            f"{record.alias} has no refresh token. Run `yt-auth add {record.alias}` again."
        )

    expiry = from_iso(record.expiry)
    if expiry is not None:
        # google-auth compares expiry against a naive UTC clock.
        expiry = expiry.astimezone(timezone.utc).replace(tzinfo=None)

    return Credentials(
        token=record.token,
        refresh_token=record.refresh_token,
        token_uri=record.token_uri,
        client_id=record.client_id,
        client_secret=record.client_secret,
        scopes=list(record.scopes),
        expiry=expiry,
    )


def update_record_from_credentials(record: ChannelRecord, credentials) -> ChannelRecord:
    """Copy the live token state back onto the record, in place."""
    record.token = credentials.token
    # Google only returns a refresh token on the first consent, so keep the old
    # one whenever the response does not carry a replacement.
    if getattr(credentials, "refresh_token", None):
        record.refresh_token = credentials.refresh_token
    if getattr(credentials, "token_uri", None):
        record.token_uri = credentials.token_uri
    if getattr(credentials, "client_id", None):
        record.client_id = credentials.client_id
    if getattr(credentials, "client_secret", None):
        record.client_secret = credentials.client_secret
    if getattr(credentials, "scopes", None):
        record.scopes = list(credentials.scopes)

    expiry = getattr(credentials, "expiry", None)
    if expiry is not None and expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=timezone.utc)
    record.expiry = to_iso(expiry)
    record.updated_at = to_iso(utcnow())
    record.needs_reauth = False
    record.last_error = None
    return record


def record_from_credentials(alias: str, credentials) -> ChannelRecord:
    record = ChannelRecord(
        alias=alias,
        client_id=getattr(credentials, "client_id", "") or "",
        client_secret=getattr(credentials, "client_secret", "") or "",
    )
    return update_record_from_credentials(record, credentials)


def _default_request():
    from google.auth.transport.requests import Request

    return Request()


def refresh_credentials(credentials, request=None):
    """Mint a new access token from the stored refresh token.

    Raises AuthError with a short reason. The reason never contains the token
    itself, only Google's error label.
    """
    from google.auth.exceptions import GoogleAuthError, RefreshError

    request = request or _default_request()
    try:
        credentials.refresh(request)
    except RefreshError as exc:
        raise AuthError(_reason(exc)) from exc
    except GoogleAuthError as exc:
        raise AuthError(_reason(exc)) from exc
    return credentials


def is_permanent_failure(message: str) -> bool:
    """Distinguish a dead grant (reauth needed) from a transient network problem."""
    lowered = message.lower()
    return any(
        marker in lowered
        for marker in ("invalid_grant", "invalid_client", "unauthorized_client", "invalid_scope")
    )


def _reason(exc: Exception) -> str:
    """Flatten a Google exception into one short line with no token material.

    RefreshError carries (message, payload, retryable) and its message is
    usually the rendered payload already, so identical or contained fragments
    are dropped rather than printed twice.
    """
    parts: list[str] = []
    for arg in getattr(exc, "args", ()):
        if isinstance(arg, str):
            candidate = arg
        elif isinstance(arg, dict):
            label = arg.get("error")
            detail = arg.get("error_description")
            candidate = ": ".join(str(p) for p in (label, detail) if p)
        else:
            continue
        candidate = " ".join(candidate.split())
        if candidate and not any(candidate in seen for seen in parts):
            parts = [seen for seen in parts if seen not in candidate]
            parts.append(candidate)

    text = " ".join(parts) or exc.__class__.__name__
    return " ".join(text.split())[:300]


def run_installed_app_flow(
    config: Config,
    port: int = 0,
    open_browser: bool = True,
    flow_factory=None,
):
    """Run the loopback installed-app flow and return fresh Credentials.

    Uses run_local_server, which spins up a loopback redirect listener. The
    deprecated out-of-band copy/paste flow is not used and is not supported by
    Google any more.
    """
    if flow_factory is None:
        from google_auth_oauthlib.flow import InstalledAppFlow

        flow_factory = InstalledAppFlow.from_client_secrets_file

    secret_path = config.require_client_secret()
    flow = flow_factory(str(secret_path), scopes=list(config.scopes))
    return flow.run_local_server(
        port=port,
        open_browser=open_browser,
        # access_type=offline is what makes Google hand back a refresh token,
        # and prompt=consent forces a fresh one even on a repeat authorization.
        access_type="offline",
        prompt="consent",
        authorization_prompt_message=(
            "Opening your browser for Google consent. If it does not open, visit:\n{url}"
        ),
        success_message=(
            "yt-auth received the authorization code. You can close this tab."
        ),
    )

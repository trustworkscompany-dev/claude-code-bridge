"""Thin wrapper over the YouTube Data API v3 calls that yt-auth itself makes.

Only one endpoint is used: channels.list(mine=true), which costs 1 quota unit
and doubles as the cheapest possible credential health check.
"""

from __future__ import annotations


class ApiError(RuntimeError):
    """Raised when the YouTube Data API rejects or cannot serve a request."""


def _default_build(credentials):
    from googleapiclient.discovery import build

    # cache_discovery=False keeps the client from writing a discovery cache into
    # the working directory on every invocation.
    return build("youtube", "v3", credentials=credentials, cache_discovery=False)


def fetch_channel(credentials, build_service=None) -> dict:
    """Return {"id", "title"} for the channel the credential belongs to.

    Costs 1 quota unit.
    """
    build_service = build_service or _default_build
    try:
        service = build_service(credentials)
        response = (
            service.channels()
            .list(part="id,snippet", mine=True)
            .execute()
        )
    except ApiError:
        raise
    except Exception as exc:
        raise ApiError(_reason(exc)) from exc

    items = (response or {}).get("items") or []
    if not items:
        raise ApiError(
            "the authorized Google account has no YouTube channel, or the granted "
            "scopes do not allow reading it. Grant youtube.readonly or youtube and "
            "pick the channel (not just the account) on the consent screen."
        )

    item = items[0]
    snippet = item.get("snippet") or {}
    return {
        "id": item.get("id") or "",
        "title": snippet.get("title") or "",
        "custom_url": snippet.get("customUrl") or "",
    }


def _reason(exc: Exception) -> str:
    """Flatten an API exception into one short line, with no token material."""
    from_details = getattr(exc, "reason", None)
    status = getattr(getattr(exc, "resp", None), "status", None)
    text = str(from_details or exc) or exc.__class__.__name__
    text = " ".join(text.split())[:300]
    return f"HTTP {status}: {text}" if status else text

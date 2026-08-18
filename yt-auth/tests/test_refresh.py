"""Tests for refresh and the credential accessors, against a mocked Google client.

Nothing here talks to Google. The token endpoint is replaced by a fake
transport and the API client is replaced by a fake discovery service.
"""

from __future__ import annotations

import json
from datetime import timedelta

import pytest

from conftest import make_record
from yt_auth import api, manager
from yt_auth.api import ApiError, fetch_channel
from yt_auth.manager import (
    UnknownAlias,
    get_credentials,
    refresh_record,
    check_channel,
)
from yt_auth.oauth import AuthError, is_permanent_failure
from yt_auth.store import from_iso, utcnow


class FakeResponse:
    def __init__(self, status, payload):
        self.status = status
        self.headers = {"content-type": "application/json"}
        self.data = json.dumps(payload).encode("utf-8")


class FakeTokenEndpoint:
    """Stands in for google.auth.transport.Request against oauth2.googleapis.com."""

    def __init__(self, status=200, payload=None):
        self.status = status
        self.payload = payload if payload is not None else {
            "access_token": "fresh-access-token",
            "expires_in": 3599,
            "token_type": "Bearer",
            "scope": "https://www.googleapis.com/auth/youtube.readonly",
        }
        self.calls = []

    def __call__(self, url=None, method="POST", body=None, headers=None, **kwargs):
        self.calls.append({"url": url, "method": method, "body": body})
        return FakeResponse(self.status, self.payload)


def invalid_grant_endpoint():
    return FakeTokenEndpoint(
        status=400,
        payload={
            "error": "invalid_grant",
            "error_description": "Token has been expired or revoked.",
        },
    )


def server_error_endpoint():
    return FakeTokenEndpoint(
        status=500,
        payload={"error": "internal_failure", "error_description": "Backend Error"},
    )


class FakeYouTube:
    """Minimal stand-in for the googleapiclient discovery service."""

    def __init__(self, items=None, error=None):
        self.items = items
        self.error = error
        self.requests = []

    def channels(self):
        return self

    def list(self, **kwargs):
        self.requests.append(kwargs)
        return self

    def execute(self):
        if self.error is not None:
            raise self.error
        items = self.items
        if items is None:
            items = [{"id": "UC_test_channel", "snippet": {"title": "Test Channel"}}]
        return {"items": items}

    def as_builder(self):
        return lambda credentials: self


class TestRefreshRecord:
    def test_valid_token_is_not_refreshed(self, store):
        record = make_record(minutes_ahead=30)
        store.put(record)
        endpoint = FakeTokenEndpoint()

        credentials = refresh_record(store, record, request=endpoint)

        assert endpoint.calls == []
        assert credentials.token == "test-access-token"

    def test_force_refreshes_a_valid_token(self, store):
        record = make_record(minutes_ahead=30)
        store.put(record)
        endpoint = FakeTokenEndpoint()

        credentials = refresh_record(store, record, request=endpoint, force=True)

        assert len(endpoint.calls) == 1
        assert credentials.token == "fresh-access-token"

    def test_expired_token_is_refreshed_and_persisted(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)
        endpoint = FakeTokenEndpoint()

        refresh_record(store, record, request=endpoint)

        stored = store.get("acc-main")
        assert stored.token == "fresh-access-token"
        assert stored.status() == "valid"
        assert from_iso(stored.expiry) > utcnow() + timedelta(minutes=30)

    def test_refresh_token_survives_a_response_without_one(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)

        refresh_record(store, record, request=FakeTokenEndpoint())

        assert store.get("acc-main").refresh_token == "test-refresh-token"

    def test_rotated_refresh_token_is_stored(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)
        endpoint = FakeTokenEndpoint(payload={
            "access_token": "fresh-access-token",
            "refresh_token": "rotated-refresh-token",
            "expires_in": 3599,
            "token_type": "Bearer",
        })

        refresh_record(store, record, request=endpoint)

        assert store.get("acc-main").refresh_token == "rotated-refresh-token"

    def test_missing_refresh_token_is_reported_before_any_network_call(self, store):
        record = make_record(refresh_token=None)
        store.put(record)
        endpoint = FakeTokenEndpoint()

        with pytest.raises(AuthError) as excinfo:
            refresh_record(store, record, request=endpoint)

        assert endpoint.calls == []
        assert "yt-auth add acc-main" in str(excinfo.value)

    def test_invalid_grant_marks_the_record_as_needing_reauth(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)

        with pytest.raises(AuthError) as excinfo:
            refresh_record(store, record, request=invalid_grant_endpoint())

        stored = store.get("acc-main")
        assert stored.status() == "needs reauth"
        assert "invalid_grant" in stored.last_error
        assert "invalid_grant" in str(excinfo.value)

    def test_transient_failure_does_not_demand_reauth(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)

        with pytest.raises(AuthError):
            refresh_record(store, record, request=server_error_endpoint())

        stored = store.get("acc-main")
        assert stored.needs_reauth is False
        assert stored.status() == "expired"
        assert stored.last_error

    def test_a_later_success_clears_the_recorded_failure(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)
        with pytest.raises(AuthError):
            refresh_record(store, record, request=server_error_endpoint())

        refresh_record(store, store.get("acc-main"), request=FakeTokenEndpoint())

        stored = store.get("acc-main")
        assert stored.last_error is None
        assert stored.needs_reauth is False

    def test_failure_reason_is_not_repeated_twice(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)

        with pytest.raises(AuthError) as excinfo:
            refresh_record(store, record, request=invalid_grant_endpoint())

        # google-auth passes both a rendered message and the raw payload, which
        # used to be concatenated into the same sentence twice.
        assert str(excinfo.value).count("invalid_grant") == 1

    def test_failure_message_never_leaks_token_material(self, store):
        record = make_record(minutes_ahead=-5)
        store.put(record)

        with pytest.raises(AuthError) as excinfo:
            refresh_record(store, record, request=invalid_grant_endpoint())

        message = str(excinfo.value)
        assert "test-refresh-token" not in message
        assert "test-client-secret" not in message
        assert "test-refresh-token" not in store.get("acc-main").last_error


class TestIsPermanentFailure:
    @pytest.mark.parametrize(
        "message", ["invalid_grant: Token has been expired", "unauthorized_client"]
    )
    def test_permanent(self, message):
        assert is_permanent_failure(message) is True

    @pytest.mark.parametrize("message", ["Backend Error", "connection reset by peer"])
    def test_transient(self, message):
        assert is_permanent_failure(message) is False


class TestGetCredentials:
    def test_returns_usable_credentials_for_a_stored_alias(self, config, store, monkeypatch):
        store.put(make_record(minutes_ahead=-5))
        monkeypatch.setattr(manager, "open_store", lambda cfg=None: store)
        endpoint = FakeTokenEndpoint()

        credentials = get_credentials("acc-main", config=config, request=endpoint)

        assert credentials.token == "fresh-access-token"
        assert credentials.valid is True

    def test_unknown_alias_raises(self, config, store, monkeypatch):
        monkeypatch.setattr(manager, "open_store", lambda cfg=None: store)

        with pytest.raises(UnknownAlias) as excinfo:
            get_credentials("nope", config=config)

        assert "nope" in str(excinfo.value)


class TestFetchChannel:
    def test_returns_id_and_title(self):
        youtube = FakeYouTube()

        channel = fetch_channel(object(), build_service=youtube.as_builder())

        assert channel["id"] == "UC_test_channel"
        assert channel["title"] == "Test Channel"
        assert youtube.requests == [{"part": "id,snippet", "mine": True}]

    def test_empty_item_list_is_an_error_with_guidance(self):
        youtube = FakeYouTube(items=[])

        with pytest.raises(ApiError) as excinfo:
            fetch_channel(object(), build_service=youtube.as_builder())

        assert "no YouTube channel" in str(excinfo.value)

    def test_api_exception_is_wrapped(self):
        youtube = FakeYouTube(error=RuntimeError("quotaExceeded"))

        with pytest.raises(ApiError) as excinfo:
            fetch_channel(object(), build_service=youtube.as_builder())

        assert "quotaExceeded" in str(excinfo.value)


class TestCheckChannel:
    def test_refreshes_then_calls_the_api(self, store):
        store.put(make_record(minutes_ahead=-5))
        youtube = FakeYouTube()
        endpoint = FakeTokenEndpoint()

        channel = check_channel(
            store, "acc-main", request=endpoint, build_service=youtube.as_builder()
        )

        assert len(endpoint.calls) == 1
        assert channel["id"] == "UC_test_channel"
        assert channel["renamed"] is False

    def test_a_renamed_channel_is_written_back(self, store):
        store.put(make_record(minutes_ahead=30))
        youtube = FakeYouTube(
            items=[{"id": "UC_test_channel", "snippet": {"title": "Renamed Channel"}}]
        )

        channel = check_channel(store, "acc-main", build_service=youtube.as_builder())

        assert channel["renamed"] is True
        assert store.get("acc-main").channel_title == "Renamed Channel"

    def test_unknown_alias_raises(self, store):
        with pytest.raises(UnknownAlias):
            check_channel(store, "missing", build_service=FakeYouTube().as_builder())

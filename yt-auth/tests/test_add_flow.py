"""End to end coverage of `add`, with the consent flow and API both faked."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from test_refresh import FakeYouTube
from yt_auth.api import ApiError
from yt_auth.config import ConfigError
from yt_auth.manager import add_channel
from yt_auth.oauth import AuthError


class FakeCredentials:
    def __init__(self, refresh_token="new-refresh-token"):
        self.token = "new-access-token"
        self.refresh_token = refresh_token
        self.token_uri = "https://oauth2.googleapis.com/token"
        self.client_id = "1234.apps.googleusercontent.com"
        self.client_secret = "test-client-secret"
        self.scopes = ["https://www.googleapis.com/auth/youtube.readonly"]
        self.expiry = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(hours=1)


class FakeFlow:
    """Records how run_local_server was called."""

    def __init__(self, credentials=None):
        self.credentials = credentials or FakeCredentials()
        self.secrets_path = None
        self.scopes = None
        self.server_kwargs = None

    def factory(self, path, scopes=None):
        self.secrets_path = path
        self.scopes = scopes
        return self

    def run_local_server(self, **kwargs):
        self.server_kwargs = kwargs
        return self.credentials


@pytest.fixture
def config_with_secret(config, tmp_path):
    secret = tmp_path / "client_secret.json"
    secret.write_text(json.dumps({"installed": {"client_id": "1234"}}), encoding="utf-8")
    config.client_secret_path = secret
    return config


def test_add_stores_a_verified_channel(config_with_secret, store):
    flow = FakeFlow()
    youtube = FakeYouTube()

    record = add_channel(
        "acc-main",
        config=config_with_secret,
        store=store,
        flow_factory=flow.factory,
        build_service=youtube.as_builder(),
    )

    stored = store.get("acc-main")
    assert record.channel_id == "UC_test_channel"
    assert stored.channel_title == "Test Channel"
    assert stored.refresh_token == "new-refresh-token"
    assert stored.scopes == ["https://www.googleapis.com/auth/youtube.readonly"]
    assert stored.status() == "valid"
    assert stored.added_at and stored.updated_at


def test_add_requests_offline_access_on_a_loopback_server(config_with_secret, store):
    flow = FakeFlow()

    add_channel(
        "acc-main",
        config=config_with_secret,
        store=store,
        port=8765,
        flow_factory=flow.factory,
        build_service=FakeYouTube().as_builder(),
    )

    assert flow.secrets_path == str(config_with_secret.client_secret_path)
    assert flow.scopes == config_with_secret.scopes
    assert flow.server_kwargs["port"] == 8765
    assert flow.server_kwargs["open_browser"] is True
    assert flow.server_kwargs["access_type"] == "offline"
    assert flow.server_kwargs["prompt"] == "consent"


def test_add_without_a_refresh_token_is_rejected(config_with_secret, store):
    flow = FakeFlow(credentials=FakeCredentials(refresh_token=None))

    with pytest.raises(AuthError) as excinfo:
        add_channel(
            "acc-main",
            config=config_with_secret,
            store=store,
            flow_factory=flow.factory,
            build_service=FakeYouTube().as_builder(),
        )

    assert "did not return a refresh token" in str(excinfo.value)
    assert store.get("acc-main") is None


def test_add_fails_cleanly_when_the_channel_lookup_fails(config_with_secret, store):
    flow = FakeFlow()
    youtube = FakeYouTube(items=[])

    with pytest.raises(ApiError):
        add_channel(
            "acc-main",
            config=config_with_secret,
            store=store,
            flow_factory=flow.factory,
            build_service=youtube.as_builder(),
        )

    assert store.get("acc-main") is None


def test_add_without_a_configured_client_secret(config, store):
    with pytest.raises(ConfigError):
        add_channel("acc-main", config=config, store=store, flow_factory=FakeFlow().factory)

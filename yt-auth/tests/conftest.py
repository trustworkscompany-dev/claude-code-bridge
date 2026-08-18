"""Shared fixtures. No test in this suite touches the network or a real keyring."""

from __future__ import annotations

import sys
import types
from datetime import timedelta

import pytest
from cryptography.fernet import Fernet

from yt_auth.config import Config
from yt_auth.store import ChannelRecord, TokenStore, to_iso, utcnow


class FakeKeyring:
    """Stand-in for the keyring module, with a switch for a broken backend."""

    def __init__(self, fail: bool = False):
        self.passwords: dict[tuple[str, str], str] = {}
        self.fail = fail

    def get_password(self, service, username):
        if self.fail:
            raise RuntimeError("no keyring backend available")
        return self.passwords.get((service, username))

    def set_password(self, service, username, password):
        if self.fail:
            raise RuntimeError("no keyring backend available")
        self.passwords[(service, username)] = password


@pytest.fixture
def fake_keyring(monkeypatch):
    fake = FakeKeyring()
    module = types.ModuleType("keyring")
    module.get_password = fake.get_password
    module.set_password = fake.set_password
    monkeypatch.setitem(sys.modules, "keyring", module)
    return fake


@pytest.fixture
def config(tmp_path) -> Config:
    return Config(
        home=tmp_path / "yt-auth-home",
        client_secret_path=None,
        scopes=[
            "https://www.googleapis.com/auth/youtube.upload",
            "https://www.googleapis.com/auth/youtube.readonly",
        ],
        keyring_service="yt-auth-test",
        allow_keyfile=False,
    )


@pytest.fixture
def store(config) -> TokenStore:
    """A store with an explicit key, so the keyring is never consulted."""
    return TokenStore(config, key=Fernet.generate_key())


def make_record(alias="acc-main", minutes_ahead=30, **overrides) -> ChannelRecord:
    record = ChannelRecord(
        alias=alias,
        client_id="1234.apps.googleusercontent.com",
        client_secret="test-client-secret",
        refresh_token="test-refresh-token",
        token="test-access-token",
        scopes=["https://www.googleapis.com/auth/youtube.readonly"],
        expiry=to_iso(utcnow() + timedelta(minutes=minutes_ahead)),
        channel_id="UC_test_channel",
        channel_title="Test Channel",
    )
    for key, value in overrides.items():
        setattr(record, key, value)
    return record


@pytest.fixture
def record() -> ChannelRecord:
    return make_record()

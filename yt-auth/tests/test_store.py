"""Tests for the encrypted credential store."""

from __future__ import annotations

import json
import os
import stat
from datetime import timedelta

import pytest
from cryptography.fernet import Fernet

from conftest import make_record
from yt_auth.store import (
    ChannelRecord,
    StoreError,
    TokenStore,
    from_iso,
    get_encryption_key,
    to_iso,
    utcnow,
)


def test_load_returns_empty_when_no_file(store):
    assert store.load() == {}
    assert store.exists() is False


def test_round_trip_preserves_fields(store, record):
    store.put(record)
    loaded = store.get("acc-main")

    assert loaded is not None
    assert loaded.alias == "acc-main"
    assert loaded.refresh_token == "test-refresh-token"
    assert loaded.channel_id == "UC_test_channel"
    assert loaded.channel_title == "Test Channel"
    assert loaded.scopes == record.scopes


def test_file_on_disk_is_encrypted(store, record):
    store.put(record)
    blob = store.path.read_bytes()

    assert b"test-refresh-token" not in blob
    assert b"acc-main" not in blob
    with pytest.raises(ValueError):
        json.loads(blob.decode("utf-8", errors="ignore"))


def test_file_and_directory_are_owner_only(store, record):
    store.put(record)

    assert stat.S_IMODE(os.stat(store.path).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(store.path.parent).st_mode) == 0o700


def test_put_sets_added_at_once_and_updates_updated_at(store, record):
    store.put(record)
    first = store.get("acc-main")

    refreshed = make_record(token="second-token")
    store.put(refreshed)
    second = store.get("acc-main")

    assert second.added_at == first.added_at
    assert from_iso(second.updated_at) >= from_iso(first.updated_at)


def test_multiple_aliases_are_isolated_and_sorted(store):
    store.put(make_record(alias="zed"))
    store.put(make_record(alias="acc-main"))
    store.put(make_record(alias="brand"))

    assert store.aliases() == ["acc-main", "brand", "zed"]
    assert store.get("brand").alias == "brand"


def test_remove(store, record):
    store.put(record)

    assert store.remove("acc-main") is True
    assert store.get("acc-main") is None
    assert store.remove("acc-main") is False


def test_wrong_key_reports_a_useful_error(config, record):
    TokenStore(config, key=Fernet.generate_key()).put(record)
    other = TokenStore(config, key=Fernet.generate_key())

    with pytest.raises(StoreError) as excinfo:
        other.load()
    assert "cannot decrypt" in str(excinfo.value)


def test_corrupt_file_is_reported_not_silently_ignored(store, record):
    store.put(record)
    store.path.write_bytes(b"not a fernet token")

    with pytest.raises(StoreError):
        store.load()


def test_atomic_write_leaves_no_temp_files_behind(store, record):
    store.put(record)
    store.put(make_record(token="another"))

    leftovers = [p.name for p in store.path.parent.iterdir() if p.name.startswith(".credentials-")]
    assert leftovers == []


def test_unknown_fields_in_stored_json_are_ignored():
    record = ChannelRecord.from_dict("acc", {"client_id": "id", "surprise": "value"})

    assert record.alias == "acc"
    assert record.client_id == "id"
    assert not hasattr(record, "surprise")


class TestStatus:
    def test_valid_when_token_is_in_the_future(self):
        assert make_record(minutes_ahead=30).status() == "valid"

    def test_expired_when_access_token_has_passed(self):
        assert make_record(minutes_ahead=-1).status() == "expired"

    def test_expired_within_the_skew_window(self):
        record = make_record()
        record.expiry = to_iso(utcnow() + timedelta(seconds=20))
        assert record.status() == "expired"

    def test_needs_reauth_without_a_refresh_token(self):
        assert make_record(refresh_token=None).status() == "needs reauth"

    def test_needs_reauth_when_flagged(self):
        assert make_record(needs_reauth=True).status() == "needs reauth"

    def test_missing_expiry_counts_as_expired(self):
        assert make_record(expiry=None).status() == "expired"


class TestEncryptionKey:
    def test_key_is_created_once_and_reused(self, config, fake_keyring):
        first = get_encryption_key(config)
        second = get_encryption_key(config)

        assert first == second
        assert len(fake_keyring.passwords) == 1

    def test_key_lands_in_the_configured_keyring_service(self, config, fake_keyring):
        get_encryption_key(config)

        service = next(iter(fake_keyring.passwords))[0]
        assert service == "yt-auth-test"

    def test_broken_keyring_is_an_error_by_default(self, config, fake_keyring):
        fake_keyring.fail = True

        with pytest.raises(StoreError):
            get_encryption_key(config)

    def test_keyfile_fallback_is_opt_in_and_owner_only(self, config, fake_keyring):
        fake_keyring.fail = True
        config.allow_keyfile = True

        key = get_encryption_key(config)

        assert config.keyfile_path.is_file()
        assert stat.S_IMODE(os.stat(config.keyfile_path).st_mode) == 0o600
        assert get_encryption_key(config) == key

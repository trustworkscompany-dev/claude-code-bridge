"""Tests for configuration resolution."""

from __future__ import annotations

import pytest

from yt_auth.config import (
    DEFAULT_SCOPES,
    ConfigError,
    expand_scopes,
    load_config,
)


def write_config(home, body: str):
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(body, encoding="utf-8")


def test_defaults_when_nothing_is_configured(tmp_path):
    config = load_config({"YT_AUTH_HOME": str(tmp_path)})

    assert config.home == tmp_path
    assert config.client_secret_path is None
    assert config.scopes == list(DEFAULT_SCOPES)
    assert config.credentials_path == tmp_path / "credentials.enc"


def test_config_file_supplies_secret_and_scopes(tmp_path):
    write_config(tmp_path, 'client_secret = "/secrets/client.json"\nscopes = ["upload"]\n')

    config = load_config({"YT_AUTH_HOME": str(tmp_path)})

    assert str(config.client_secret_path) == "/secrets/client.json"
    assert config.scopes == ["https://www.googleapis.com/auth/youtube.upload"]


def test_environment_beats_the_config_file(tmp_path):
    write_config(tmp_path, 'client_secret = "/from/file.json"\nscopes = ["upload"]\n')

    config = load_config({
        "YT_AUTH_HOME": str(tmp_path),
        "YT_AUTH_CLIENT_SECRET": "/from/env.json",
        "YT_AUTH_SCOPES": "readonly,youtube",
    })

    assert str(config.client_secret_path) == "/from/env.json"
    assert config.scopes == [
        "https://www.googleapis.com/auth/youtube.readonly",
        "https://www.googleapis.com/auth/youtube",
    ]


def test_missing_client_secret_explains_how_to_set_one(tmp_path):
    config = load_config({"YT_AUTH_HOME": str(tmp_path)})

    with pytest.raises(ConfigError) as excinfo:
        config.require_client_secret()

    assert "YT_AUTH_CLIENT_SECRET" in str(excinfo.value)


def test_client_secret_must_exist_on_disk(tmp_path):
    config = load_config({
        "YT_AUTH_HOME": str(tmp_path),
        "YT_AUTH_CLIENT_SECRET": str(tmp_path / "absent.json"),
    })

    with pytest.raises(ConfigError) as excinfo:
        config.require_client_secret()

    assert "not found" in str(excinfo.value)


def test_broken_toml_is_reported(tmp_path):
    write_config(tmp_path, "client_secret = \n")

    with pytest.raises(ConfigError):
        load_config({"YT_AUTH_HOME": str(tmp_path)})


class TestExpandScopes:
    def test_short_names_and_urls_mix(self):
        assert expand_scopes(["upload", "https://www.googleapis.com/auth/youtube"]) == [
            "https://www.googleapis.com/auth/youtube.upload",
            "https://www.googleapis.com/auth/youtube",
        ]

    def test_duplicates_are_dropped_and_order_kept(self):
        assert expand_scopes(["readonly", "youtube.readonly", "upload"]) == [
            "https://www.googleapis.com/auth/youtube.readonly",
            "https://www.googleapis.com/auth/youtube.upload",
        ]

    def test_unknown_short_name_is_rejected(self):
        with pytest.raises(ConfigError):
            expand_scopes(["not-a-scope"])

    def test_empty_list_is_rejected(self):
        with pytest.raises(ConfigError):
            expand_scopes([])

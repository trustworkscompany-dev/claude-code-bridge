"""Tests for the command line surface, with the store and Google calls faked."""

from __future__ import annotations

import json

import pytest
from click.testing import CliRunner

from conftest import make_record
from yt_auth import cli
from yt_auth.oauth import AuthError


@pytest.fixture
def runner():
    return CliRunner()


@pytest.fixture
def wired(monkeypatch, config, store):
    """Point the CLI at the temp config and the keyless test store."""
    monkeypatch.setattr(cli, "load_config", lambda: config)
    monkeypatch.setattr(cli, "open_store", lambda cfg=None: store)
    return store


def test_list_is_friendly_when_empty(runner, wired):
    result = runner.invoke(cli.main, ["list"])

    assert result.exit_code == 0
    assert "no channels stored" in result.output


def test_list_shows_channel_identity_and_status(runner, wired):
    wired.put(make_record(alias="acc-main"))
    wired.put(make_record(alias="brand", minutes_ahead=-5, channel_title="Brand"))

    result = runner.invoke(cli.main, ["list"])

    assert result.exit_code == 0
    assert "acc-main" in result.output
    assert "Test Channel" in result.output
    assert "UC_test_channel" in result.output
    assert "valid" in result.output
    assert "expired" in result.output


def test_list_never_prints_secrets(runner, wired):
    wired.put(make_record())

    result = runner.invoke(cli.main, ["list", "--json"])

    assert "test-refresh-token" not in result.output
    assert "test-client-secret" not in result.output
    payload = json.loads(result.output)
    assert payload[0]["alias"] == "acc-main"
    assert payload[0]["status"] == "valid"


def test_list_surfaces_the_last_failure(runner, wired):
    wired.put(make_record(needs_reauth=True, last_error="invalid_grant: revoked"))

    result = runner.invoke(cli.main, ["list"])

    assert "needs reauth" in result.output
    assert "invalid_grant" in result.output


def test_refresh_requires_exactly_one_target(runner, wired):
    both = runner.invoke(cli.main, ["refresh", "acc-main", "--all"])
    neither = runner.invoke(cli.main, ["refresh"])

    assert both.exit_code == 1
    assert neither.exit_code == 1
    assert "exactly one" in both.output + both.stderr


def test_refresh_unknown_alias_fails(runner, wired):
    result = runner.invoke(cli.main, ["refresh", "ghost"])

    assert result.exit_code == 1


def test_refresh_all_reports_each_outcome_and_exits_nonzero(runner, wired, monkeypatch):
    wired.put(make_record(alias="acc-main"))
    wired.put(make_record(alias="brand"))

    def fake_refresh(store, record, request=None, force=False):
        if record.alias == "brand":
            record.needs_reauth = True
            raise AuthError("invalid_grant: Token has been expired or revoked.")
        return object()

    monkeypatch.setattr(cli, "refresh_record", fake_refresh)

    result = runner.invoke(cli.main, ["refresh", "--all"])

    assert result.exit_code == 1
    assert "acc-main: ok" in result.output
    assert "brand: failed" in result.output
    assert "invalid_grant" in result.output
    assert "yt-auth add brand --force" in result.output


def test_refresh_all_succeeds_quietly(runner, wired, monkeypatch):
    wired.put(make_record(alias="acc-main"))
    monkeypatch.setattr(cli, "refresh_record", lambda *a, **k: object())

    result = runner.invoke(cli.main, ["refresh", "--all"])

    assert result.exit_code == 0
    assert "acc-main: ok" in result.output


def test_test_command_reports_the_verified_channel(runner, wired, monkeypatch):
    wired.put(make_record())
    monkeypatch.setattr(
        cli,
        "check_channel",
        lambda store, alias: {"id": "UC_x", "title": "Verified", "renamed": False},
    )

    result = runner.invoke(cli.main, ["test", "acc-main"])

    assert result.exit_code == 0
    assert "Verified" in result.output
    assert "1 quota unit" in result.output


def test_remove_deletes_after_confirmation(runner, wired):
    wired.put(make_record())

    result = runner.invoke(cli.main, ["remove", "acc-main"], input="y\n")

    assert result.exit_code == 0
    assert wired.get("acc-main") is None


def test_remove_aborts_when_declined(runner, wired):
    wired.put(make_record())

    result = runner.invoke(cli.main, ["remove", "acc-main"], input="n\n")

    assert result.exit_code != 0
    assert wired.get("acc-main") is not None


def test_remove_unknown_alias_fails(runner, wired):
    result = runner.invoke(cli.main, ["remove", "ghost", "--yes"])

    assert result.exit_code == 1


def test_add_refuses_to_clobber_an_existing_alias(runner, wired):
    wired.put(make_record())

    result = runner.invoke(cli.main, ["add", "acc-main"])

    assert result.exit_code == 1
    assert "--force" in result.output + result.stderr


def test_add_stores_the_verified_channel(runner, wired, monkeypatch):
    monkeypatch.setattr(
        cli,
        "add_channel",
        lambda alias, **kwargs: make_record(alias=alias, channel_title="New Channel"),
    )

    result = runner.invoke(cli.main, ["add", "fresh"])

    assert result.exit_code == 0
    assert "stored fresh" in result.output
    assert "New Channel" in result.output


def test_info_lists_the_resolved_scopes(runner, wired, config):
    result = runner.invoke(cli.main, ["info"])

    assert result.exit_code == 0
    for scope in config.scopes:
        assert scope in result.output

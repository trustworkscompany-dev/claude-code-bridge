"""Encrypted credential storage.

Records live in a single Fernet-encrypted JSON blob at ~/.yt-auth/credentials.enc.
The Fernet key itself is held by the OS keyring, so the file on disk is useless
on its own. A 0600 key file is available as an opt-in fallback for headless
machines with no keyring backend.
"""

from __future__ import annotations

import json
import os
import stat
import tempfile
from dataclasses import dataclass, asdict, field
from datetime import datetime, timezone
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

from .config import Config, KEYRING_USERNAME

STORE_VERSION = 1


class StoreError(RuntimeError):
    """Raised when the credential store cannot be read, written, or unlocked."""


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def to_iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def from_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


@dataclass
class ChannelRecord:
    """Everything needed to rebuild a Credentials object for one channel."""

    alias: str
    client_id: str
    client_secret: str
    refresh_token: str | None = None
    token: str | None = None
    token_uri: str = "https://oauth2.googleapis.com/token"
    scopes: list[str] = field(default_factory=list)
    expiry: str | None = None
    channel_id: str | None = None
    channel_title: str | None = None
    added_at: str | None = None
    updated_at: str | None = None
    # Set when Google rejects the refresh token, so `list` can say "needs reauth"
    # instead of pretending a dead credential is merely expired.
    needs_reauth: bool = False
    last_error: str | None = None

    @classmethod
    def from_dict(cls, alias: str, data: dict) -> "ChannelRecord":
        known = {f for f in cls.__dataclass_fields__}
        payload = {k: v for k, v in data.items() if k in known}
        payload["alias"] = alias
        payload.setdefault("client_id", "")
        payload.setdefault("client_secret", "")
        payload["scopes"] = list(payload.get("scopes") or [])
        return cls(**payload)

    def to_dict(self) -> dict:
        data = asdict(self)
        data.pop("alias", None)
        return data

    def is_expired(self, now: datetime | None = None, skew_seconds: int = 60) -> bool:
        """True when the access token is missing or too close to its expiry."""
        if not self.token:
            return True
        expiry = from_iso(self.expiry)
        if expiry is None:
            return True
        now = now or utcnow()
        return (expiry - now).total_seconds() <= skew_seconds

    def status(self, now: datetime | None = None) -> str:
        if self.needs_reauth or not self.refresh_token:
            return "needs reauth"
        return "expired" if self.is_expired(now) else "valid"


def _load_keyring():
    try:
        import keyring  # imported lazily so tests can run without a backend
    except ImportError as exc:  # pragma: no cover - keyring is a hard dependency
        raise StoreError("keyring is not installed") from exc
    return keyring


def _keyring_get(config: Config) -> str | None:
    keyring = _load_keyring()
    try:
        return keyring.get_password(config.keyring_service, KEYRING_USERNAME)
    except Exception as exc:  # keyring raises backend-specific errors
        raise StoreError(f"keyring lookup failed: {exc}") from exc


def _keyring_set(config: Config, key: str) -> None:
    keyring = _load_keyring()
    try:
        keyring.set_password(config.keyring_service, KEYRING_USERNAME, key)
    except Exception as exc:
        raise StoreError(f"keyring write failed: {exc}") from exc


def _read_keyfile(config: Config) -> str | None:
    path = config.keyfile_path
    if not path.is_file():
        return None
    return path.read_text(encoding="utf-8").strip() or None


def _write_keyfile(config: Config, key: str) -> None:
    path = config.keyfile_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(key, encoding="utf-8")
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)


def get_encryption_key(config: Config, create: bool = True) -> bytes:
    """Fetch the Fernet key, creating one on first use."""
    try:
        key = _keyring_get(config)
    except StoreError:
        if not config.allow_keyfile:
            raise
        key = None

    if key is None and config.allow_keyfile:
        key = _read_keyfile(config)

    if key:
        return key.encode("utf-8")

    if not create:
        raise StoreError(
            "no encryption key found. Run `yt-auth add <alias>` to create the store."
        )

    new_key = Fernet.generate_key().decode("utf-8")
    try:
        _keyring_set(config, new_key)
    except StoreError:
        if not config.allow_keyfile:
            raise
        _write_keyfile(config, new_key)
    return new_key.encode("utf-8")


class TokenStore:
    """Read and write the encrypted credential file."""

    def __init__(self, config: Config, key: bytes | None = None):
        self.config = config
        self._key = key
        self._fernet: Fernet | None = None

    def _cipher(self, create_key: bool = True) -> Fernet:
        if self._fernet is None:
            key = self._key or get_encryption_key(self.config, create=create_key)
            try:
                self._fernet = Fernet(key)
            except (ValueError, TypeError) as exc:
                raise StoreError(f"stored encryption key is not a valid Fernet key: {exc}") from exc
        return self._fernet

    @property
    def path(self) -> Path:
        return self.config.credentials_path

    def exists(self) -> bool:
        return self.path.is_file()

    def load(self) -> dict[str, ChannelRecord]:
        if not self.exists():
            return {}
        blob = self.path.read_bytes()
        if not blob.strip():
            return {}
        try:
            plaintext = self._cipher(create_key=False).decrypt(blob)
        except InvalidToken as exc:
            raise StoreError(
                f"cannot decrypt {self.path}. The keyring entry for service "
                f"{self.config.keyring_service!r} is missing or does not match this file."
            ) from exc
        try:
            data = json.loads(plaintext.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise StoreError(f"credential store is corrupt: {exc}") from exc

        channels = data.get("channels", {}) if isinstance(data, dict) else {}
        return {
            alias: ChannelRecord.from_dict(alias, record)
            for alias, record in sorted(channels.items())
        }

    def save(self, records: dict[str, ChannelRecord]) -> None:
        payload = {
            "version": STORE_VERSION,
            "updated_at": to_iso(utcnow()),
            "channels": {alias: rec.to_dict() for alias, rec in sorted(records.items())},
        }
        blob = self._cipher().encrypt(json.dumps(payload, indent=2).encode("utf-8"))
        self._atomic_write(blob)

    def _atomic_write(self, blob: bytes) -> None:
        """Write via a 0600 temp file in the same directory, then rename."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.path.parent, stat.S_IRWXU)
        fd, tmp_name = tempfile.mkstemp(dir=str(self.path.parent), prefix=".credentials-")
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(blob)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp_path, stat.S_IRUSR | stat.S_IWUSR)
            os.replace(tmp_path, self.path)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

    def get(self, alias: str) -> ChannelRecord | None:
        return self.load().get(alias)

    def put(self, record: ChannelRecord) -> None:
        records = self.load()
        existing = records.get(record.alias)
        record.added_at = (existing.added_at if existing else None) or to_iso(utcnow())
        record.updated_at = to_iso(utcnow())
        records[record.alias] = record
        self.save(records)

    def remove(self, alias: str) -> bool:
        records = self.load()
        if alias not in records:
            return False
        del records[alias]
        self.save(records)
        return True

    def aliases(self) -> list[str]:
        return sorted(self.load())

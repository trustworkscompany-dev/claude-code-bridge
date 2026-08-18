"""Configuration loading for yt-auth.

Resolution order for every setting: environment variable, then
~/.yt-auth/config.toml, then a built-in default.
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_HOME = Path.home() / ".yt-auth"

ENV_HOME = "YT_AUTH_HOME"
ENV_CLIENT_SECRET = "YT_AUTH_CLIENT_SECRET"
ENV_SCOPES = "YT_AUTH_SCOPES"
ENV_KEYRING_SERVICE = "YT_AUTH_KEYRING_SERVICE"
ENV_ALLOW_KEYFILE = "YT_AUTH_ALLOW_KEYFILE"

DEFAULT_KEYRING_SERVICE = "yt-auth"
KEYRING_USERNAME = "credential-store-key"

# Short names accepted in config.toml / YT_AUTH_SCOPES, plus their real values.
SCOPE_ALIASES = {
    "upload": "https://www.googleapis.com/auth/youtube.upload",
    "youtube.upload": "https://www.googleapis.com/auth/youtube.upload",
    "readonly": "https://www.googleapis.com/auth/youtube.readonly",
    "youtube.readonly": "https://www.googleapis.com/auth/youtube.readonly",
    "youtube": "https://www.googleapis.com/auth/youtube",
    "force-ssl": "https://www.googleapis.com/auth/youtube.force-ssl",
    "youtube.force-ssl": "https://www.googleapis.com/auth/youtube.force-ssl",
    "partner-audit": "https://www.googleapis.com/auth/youtubepartner",
}

DEFAULT_SCOPES = (
    SCOPE_ALIASES["upload"],
    SCOPE_ALIASES["readonly"],
    SCOPE_ALIASES["youtube"],
)


class ConfigError(RuntimeError):
    """Raised when the on-disk configuration cannot be used as written."""


def expand_scopes(values) -> list[str]:
    """Turn a mix of short names and full scope URLs into full scope URLs.

    Order is preserved and duplicates are dropped, because Google returns the
    granted scopes in its own order and we compare them as sets later on.
    """
    resolved: list[str] = []
    for raw in values:
        name = str(raw).strip()
        if not name:
            continue
        scope = SCOPE_ALIASES.get(name, name)
        if not scope.startswith("https://"):
            raise ConfigError(
                f"unknown scope {name!r}: use a full https:// scope URL or one of "
                + ", ".join(sorted(SCOPE_ALIASES))
            )
        if scope not in resolved:
            resolved.append(scope)
    if not resolved:
        raise ConfigError("no scopes configured")
    return resolved


@dataclass
class Config:
    home: Path
    client_secret_path: Path | None
    scopes: list[str] = field(default_factory=lambda: list(DEFAULT_SCOPES))
    keyring_service: str = DEFAULT_KEYRING_SERVICE
    allow_keyfile: bool = False

    @property
    def credentials_path(self) -> Path:
        return self.home / "credentials.enc"

    @property
    def config_path(self) -> Path:
        return self.home / "config.toml"

    @property
    def keyfile_path(self) -> Path:
        return self.home / "store.key"

    def require_client_secret(self) -> Path:
        """Return the client_secret.json path, or explain how to set one."""
        if self.client_secret_path is None:
            raise ConfigError(
                "no client_secret.json configured. Set "
                f"{ENV_CLIENT_SECRET}=/path/to/client_secret.json or add "
                f'client_secret = "/path/to/client_secret.json" to {self.config_path}'
            )
        path = self.client_secret_path
        if not path.is_file():
            raise ConfigError(f"client secret file not found: {path}")
        return path


def _read_toml(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        with path.open("rb") as handle:
            return tomllib.load(handle)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"{path} is not valid TOML: {exc}") from exc


def _truthy(value: str | None) -> bool:
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def load_config(env: dict | None = None) -> Config:
    """Build the effective configuration from the environment and config.toml."""
    env = os.environ if env is None else env

    home = Path(env.get(ENV_HOME) or DEFAULT_HOME).expanduser()
    data = _read_toml(home / "config.toml")

    secret_raw = env.get(ENV_CLIENT_SECRET) or data.get("client_secret")
    secret = Path(str(secret_raw)).expanduser() if secret_raw else None

    scopes_raw = env.get(ENV_SCOPES)
    if scopes_raw:
        scopes = expand_scopes(scopes_raw.replace(",", " ").split())
    elif data.get("scopes"):
        scopes = expand_scopes(data["scopes"])
    else:
        scopes = list(DEFAULT_SCOPES)

    service = (
        env.get(ENV_KEYRING_SERVICE)
        or data.get("keyring_service")
        or DEFAULT_KEYRING_SERVICE
    )

    allow_keyfile = (
        _truthy(env.get(ENV_ALLOW_KEYFILE))
        if env.get(ENV_ALLOW_KEYFILE) is not None
        else bool(data.get("allow_keyfile", False))
    )

    return Config(
        home=home,
        client_secret_path=secret,
        scopes=scopes,
        keyring_service=str(service),
        allow_keyfile=allow_keyfile,
    )

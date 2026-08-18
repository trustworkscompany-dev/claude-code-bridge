"""yt-auth: YouTube Data API v3 OAuth credentials for several channels at once."""

from .api import ApiError
from .config import Config, ConfigError, load_config
from .manager import (
    UnknownAlias,
    add_channel,
    get_credentials,
    open_store,
    refresh_record,
    check_channel,
)
from .oauth import AuthError
from .store import ChannelRecord, StoreError, TokenStore

__version__ = "0.1.0"

__all__ = [
    "ApiError",
    "AuthError",
    "ChannelRecord",
    "Config",
    "ConfigError",
    "StoreError",
    "TokenStore",
    "UnknownAlias",
    "add_channel",
    "get_credentials",
    "load_config",
    "open_store",
    "refresh_record",
    "check_channel",
    "__version__",
]

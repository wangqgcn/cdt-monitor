"""Error types whose messages are safe to log and to send to Telegram."""


class AppError(Exception):
    """Base class: the message never contains secrets and may be shown to users."""


class ApiError(AppError):
    """A cloud or Telegram API call failed."""


class ConfigError(AppError, ValueError):
    """config.json is missing or invalid."""


class StateError(AppError):
    """A runtime state file under the data directory is corrupt."""


class UserError(AppError):
    """A request was refused: bad input, or not allowed in the current state."""


def safe_error(error: BaseException) -> str:
    """Message that is safe to log.

    Raw SDK / HTTP exception text can embed signed URLs, AccessKeys or the bot token,
    so anything that is not one of our own errors is reduced to its type name.
    """
    return str(error) if isinstance(error, AppError) else type(error).__name__

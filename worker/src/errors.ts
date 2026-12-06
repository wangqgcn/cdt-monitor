/** Error types whose messages are safe to log and to send to Telegram. */

/** Base class: the message never contains secrets and may be shown to users. */
export class AppError extends Error {
  override name = 'AppError';
}

/** A cloud or Telegram API call failed. */
export class ApiError extends AppError {
  override name = 'ApiError';
}

/** The CONFIG secret is missing or invalid. */
export class ConfigError extends AppError {
  override name = 'ConfigError';
}

/** A request was refused: bad input, or not allowed in the current state. */
export class UserError extends AppError {
  override name = 'UserError';
}

/**
 * Message that is safe to log.
 *
 * Raw fetch / runtime error text can embed signed request bodies, AccessKeys or the bot token,
 * so anything that is not one of our own errors is reduced to its type name.
 */
export function safeError(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (error instanceof Error) return error.name || 'Error';
  return typeof error;
}

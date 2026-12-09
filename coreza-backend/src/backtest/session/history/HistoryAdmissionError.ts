type HistoryErrorCode =
  | "HISTORY_PLATFORM_UNSUPPORTED"
  | "HISTORY_FILESYSTEM_UNSUPPORTED"
  | "HISTORY_SPOOL_INVALID_CONFIG"
  | "HISTORY_SPOOL_LOCKED"
  | "HISTORY_SPOOL_ID_MISMATCH"
  | "HISTORY_SPOOL_UNSAFE_PATH"
  | "HISTORY_SPOOL_CORRUPT"
  | "HISTORY_SPOOL_FULL"
  | "HISTORY_DISK_LOW"
  | "HISTORY_ARCHIVE_SCHEMA_UNAVAILABLE"
  | "HISTORY_USER_QUOTA"
  | "HISTORY_CONCURRENCY_LIMIT"
  | "HISTORY_BACKEND_UNAVAILABLE";

export class HistoryAdmissionError extends Error {
  readonly isOperational = true;

  constructor(readonly code: HistoryErrorCode, message: string, readonly statusCode: 409 | 429 | 503 = 503) {
    super(message);
  }
}

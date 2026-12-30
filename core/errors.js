/** A failure with a stable code and optional machine-readable details. */
export class MigrationError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'MigrationError'
    this.code = options.code ?? 'MIGRATION_FAILED'
    this.details = options.details
  }
}

export function issue(code, message, details) {
  return details === undefined ? { code, message } : { code, message, details }
}

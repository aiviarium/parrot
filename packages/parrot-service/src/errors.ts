// Errors the runtime answers with. Each code is a core Sparrow status, so the facet passes them on as they
// are, and the runtime stays usable without a Sparrow session.
export type ErrorCode =
  | "not_found"
  | "permission_denied"
  | "invalid_argument"
  | "failed_precondition"
  | "unimplemented"
  | "aborted"
  | "resource_exhausted"
  | "unavailable"

export class ParrotError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "ParrotError"
  }
}

export const notFound = (what: string) => new ParrotError("not_found", `${what} does not exist`)

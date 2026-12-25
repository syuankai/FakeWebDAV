export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (m = "Bad Request") => new HttpError(400, m);
export const forbidden = (m = "Forbidden") => new HttpError(403, m);
export const notFound = (m = "Not Found") => new HttpError(404, m);
export const conflict = (m = "Conflict") => new HttpError(409, m);
export const preconditionFailed = (m = "Precondition Failed") =>
  new HttpError(412, m);
export const locked = (m = "Locked") => new HttpError(423, m);

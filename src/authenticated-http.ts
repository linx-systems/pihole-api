/**
 * Request layer that handles Pi-hole sessions for endpoint calls.
 */

import { type PiholeError, PiholeErrorCode, createError } from "./errors.js";
import type {
  HttpClient,
  HttpRequestOptions,
  RawRequestOptions,
} from "./http.js";
import { type Result, err } from "./result.js";
import type { SessionManager } from "./session.js";

/** The request methods endpoint classes use. `HttpClient` satisfies it. */
export interface RequestClient {
  request<T>(
    options: HttpRequestOptions,
    authHeaders?: Record<string, string>,
  ): Promise<Result<T, PiholeError>>;
  requestRaw<T>(
    options: RawRequestOptions,
    read: (response: Response) => Promise<T>,
    authHeaders?: Record<string, string>,
  ): Promise<Result<T, PiholeError>>;
}

/**
 * Sends requests with the current session: logs in when needed, refreshes
 * the session before it expires and logs in again once after a 401.
 *
 * Auth headers passed by callers are ignored; the session's are used.
 * Without a configured password, requests go out with whatever session
 * exists (none for a passwordless Pi-hole).
 */
export class AuthenticatedHttpClient implements RequestClient {
  constructor(
    private http: HttpClient,
    private session: SessionManager,
  ) {}

  request<T>(options: HttpRequestOptions): Promise<Result<T, PiholeError>> {
    return this.withSession((headers) => this.http.request<T>(options, headers));
  }

  requestRaw<T>(
    options: RawRequestOptions,
    read: (response: Response) => Promise<T>,
  ): Promise<Result<T, PiholeError>> {
    return this.withSession((headers) =>
      this.http.requestRaw<T>(options, read, headers),
    );
  }

  private async withSession<T>(
    send: (
      headers: Record<string, string> | undefined,
    ) => Promise<Result<T, PiholeError>>,
  ): Promise<Result<T, PiholeError>> {
    const canLogin = this.session.hasPassword();

    if (canLogin && !(await this.session.ensureSession())) {
      return err(this.loginError());
    }

    let result = await send(this.session.getAuthHeaders());

    if (!result.ok && result.error.status === 401 && canLogin) {
      if (!(await this.session.handleUnauthorized())) {
        return err(this.loginError());
      }
      result = await send(this.session.getAuthHeaders());
    }

    if (result.ok) {
      this.session.touch();
    }
    return result;
  }

  private loginError(): PiholeError {
    return this.session.isTotpRequired()
      ? createError(PiholeErrorCode.TotpRequired, "TOTP code required", 401, {
          hint: "Call connect(totp) with the current code",
        })
      : createError(PiholeErrorCode.Unauthorized, "Not authenticated", 401);
  }
}

/**
 * Session manager for Pi-hole authentication.
 */

import { PiholeErrorCode } from "./errors.js";
import type { HttpClient } from "./http.js";
import { isOk } from "./result.js";
import type { AuthResponse, Session } from "./types/auth.js";

/** Session state */
export interface SessionState {
  /** Session ID (null when passwordless) */
  sid: string | null;
  /** CSRF token */
  csrf: string;
  /** Expiry timestamp (Unix ms) */
  expiresAt: number;
  /** Whether TOTP is required */
  totpRequired: boolean;
  /** Whether server has no password set */
  passwordless: boolean;
}

/** Session manager configuration */
export interface SessionConfig {
  /** Password for authentication */
  password?: string;
  /** Pre-existing session ID */
  sid?: string;
  /** Pre-existing CSRF token */
  csrf?: string;
  /** Auto-refresh sessions before expiry */
  autoRefresh: boolean;
  /** Seconds before expiry to trigger refresh */
  refreshThreshold: number;
}

/** Default session configuration */
export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  autoRefresh: true,
  refreshThreshold: 60,
};

/**
 * Manages Pi-hole session authentication.
 */
export class SessionManager {
  private http: HttpClient;
  private config: SessionConfig;
  private state: SessionState | null = null;
  private password: string | null = null;
  private refreshPromise: Promise<boolean> | null = null;
  /** Session lifetime in ms; Pi-hole extends it on every authenticated request */
  private validityMs = 300000;

  constructor(http: HttpClient, config: Partial<SessionConfig> = {}) {
    this.http = http;
    this.config = { ...DEFAULT_SESSION_CONFIG, ...config };

    // Store password if provided (including empty string for passwordless)
    if (config.password !== undefined) {
      this.password = config.password;
    }

    // Initialize from pre-existing session
    if (config.sid && config.csrf) {
      this.state = {
        sid: config.sid,
        csrf: config.csrf,
        expiresAt: Date.now() + this.validityMs, // Assume 5 minutes
        totpRequired: false,
        passwordless: false,
      };
    }
  }

  /** Check if we have a valid session */
  hasSession(): boolean {
    return this.state !== null && !this.isExpired();
  }

  /** Check if session is expired */
  isExpired(): boolean {
    if (!this.state) return true;
    return Date.now() >= this.state.expiresAt;
  }

  /** Check if session needs refresh */
  needsRefresh(): boolean {
    if (!this.state || !this.config.autoRefresh) return false;
    if (this.state.passwordless) return false;
    const threshold = this.config.refreshThreshold * 1000;
    return Date.now() >= this.state.expiresAt - threshold;
  }

  /** Check if TOTP is required */
  isTotpRequired(): boolean {
    return this.state?.totpRequired ?? false;
  }

  /** Get auth headers for requests */
  getAuthHeaders(): Record<string, string> | undefined {
    if (!this.state || this.state.passwordless || !this.state.sid)
      return undefined;
    return {
      "X-FTL-SID": this.state.sid,
      "X-FTL-CSRF": this.state.csrf,
    };
  }

  /** Set password for authentication */
  setPassword(password: string): void {
    this.password = password;
  }

  /** Clear session state */
  clear(): void {
    this.state = null;
    this.refreshPromise = null;
  }

  /**
   * Ensure we have a valid session, authenticating if necessary.
   */
  async ensureSession(): Promise<boolean> {
    // Already have valid session
    if (this.hasSession() && !this.needsRefresh()) {
      return true;
    }

    return this.runExclusive(async () => {
      const previous = this.state;
      if (await this.authenticate()) {
        return true;
      }
      // An early refresh failed (e.g. TOTP needed): keep using the old
      // session until it actually expires.
      if (previous?.sid && Date.now() < previous.expiresAt) {
        this.state = previous;
        return true;
      }
      return false;
    });
  }

  /**
   * Run an authentication attempt, sharing it with concurrent callers so
   * that parallel requests do not each create their own Pi-hole session.
   */
  private runExclusive(fn: () => Promise<boolean>): Promise<boolean> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }
    const promise = fn().finally(() => {
      if (this.refreshPromise === promise) {
        this.refreshPromise = null;
      }
    });
    this.refreshPromise = promise;
    return promise;
  }

  /**
   * Record a successful authenticated request. Pi-hole extends a session's
   * validity on every request, so the local expiry moves forward too.
   */
  touch(): void {
    if (!this.state || this.state.passwordless || !this.state.sid) return;
    this.state.expiresAt = Date.now() + this.validityMs;
  }

  /**
   * Authenticate with Pi-hole.
   */
  async authenticate(totp?: string): Promise<boolean> {
    if (this.password === undefined || this.password === null) {
      return false;
    }

    const body: { password: string; totp?: string } = {
      password: this.password,
    };
    if (totp) {
      body.totp = totp;
    }

    const result = await this.http.request<AuthResponse>({
      method: "POST",
      path: "/api/auth",
      body,
      noRetry: true,
    });

    if (!isOk(result)) {
      // Check for TOTP requirement
      if (result.error.code === PiholeErrorCode.TotpRequired) {
        this.state = {
          sid: "",
          csrf: "",
          expiresAt: 0,
          totpRequired: true,
          passwordless: false,
        };
      }
      return false;
    }

    const session = result.data.session;
    this.updateSession(session);
    return true;
  }

  /**
   * Logout and invalidate session.
   */
  async logout(): Promise<boolean> {
    if (!this.state) {
      return true;
    }

    // No server-side session to invalidate when passwordless
    if (this.state.passwordless) {
      this.clear();
      return true;
    }

    const result = await this.http.request<void>(
      {
        method: "DELETE",
        path: "/api/auth",
        noRetry: true,
      },
      this.getAuthHeaders(),
    );

    // Always clear local session
    this.clear();

    // Treat 401 as success (already logged out)
    if (!isOk(result) && result.error.status === 401) {
      return true;
    }

    return isOk(result);
  }

  /**
   * Handle 401 response by re-authenticating.
   */
  async handleUnauthorized(): Promise<boolean> {
    return this.runExclusive(() => {
      this.state = null;
      return this.authenticate();
    });
  }

  /** Whether a password was configured */
  hasPassword(): boolean {
    return this.password !== null;
  }

  /** Whether the server has no password set */
  isPasswordless(): boolean {
    return this.state?.passwordless ?? false;
  }

  /** Clear stored password */
  clearPassword(): void {
    this.password = null;
  }

  /**
   * Update session state from auth response.
   */
  private updateSession(session: Session): void {
    const isPasswordless = session.sid === null || session.validity === -1;
    if (!isPasswordless && session.validity > 0) {
      this.validityMs = session.validity * 1000;
    }
    this.state = {
      sid: session.sid,
      csrf: session.csrf ?? "",
      expiresAt: isPasswordless ? Infinity : Date.now() + session.validity * 1000,
      totpRequired: false,
      passwordless: isPasswordless,
    };
  }
}

import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '../config';

export const ACCESS_TOKEN_KEY = 'notes.accessToken';
export const REFRESH_TOKEN_KEY = 'notes.refreshToken';
// Changes on sign-in and sign-out only, not when the refresh token rotates.
const SESSION_KEY = 'notes.session';
const TIMEOUT = 15_000;

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);

  private readonly token = signal(localStorage.getItem(ACCESS_TOKEN_KEY));
  readonly accessToken = this.token.asReadonly();
  readonly isAuthenticated = computed(() => this.token() !== null);

  private pendingRefresh: Promise<string | null> | null = null;

  constructor() {
    // Another tab signed in or out: start over with whatever is stored now.
    window.addEventListener('storage', (event) => {
      if (event.key === SESSION_KEY || event.key === null) {
        window.location.reload();
      } else if (event.key === ACCESS_TOKEN_KEY) {
        this.token.set(event.newValue);
      }
    });
  }

  signIn(email: string, password: string): Promise<void> {
    return this.startSession('/auth/token', email, password);
  }

  signUp(email: string, password: string): Promise<void> {
    return this.startSession('/auth/sign-up', email, password);
  }

  /**
   * A new access token to replace `staleToken`, or `null` when the session is over.
   * Rejects, keeping the session, when the API can't be reached.
   */
  refresh(staleToken: string | null): Promise<string | null> {
    this.pendingRefresh ??= this.withLock(() => this.rotate(staleToken)).finally(
      () => (this.pendingRefresh = null),
    );
    return this.pendingRefresh;
  }

  async signOut(): Promise<void> {
    await this.withLock(async () => {
      const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
      this.clear();
      if (refreshToken) {
        // Signing out locally must work even if the API is down.
        await this.post('/auth/token/revoke', { refreshToken }).catch(() => undefined);
      }
    });
    await this.router.navigate(['/login']);
  }

  private async startSession(path: string, email: string, password: string): Promise<void> {
    await this.withLock(async () => {
      this.store(await this.post<Tokens>(path, { email, password }));
      localStorage.setItem(SESSION_KEY, crypto.randomUUID());
    });
  }

  // Refresh tokens are single-use and reuse ends the session, so this only runs under the lock.
  private async rotate(staleToken: string | null): Promise<string | null> {
    // Read storage, not the signal: another tab's update may not have reached this one yet.
    const current = localStorage.getItem(ACCESS_TOKEN_KEY);
    if (current && current !== staleToken) {
      this.token.set(current);
      return current;
    }
    const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
    if (refreshToken) {
      try {
        const tokens = await this.post<Tokens>('/auth/token/refresh', { refreshToken });
        this.store(tokens);
        return tokens.accessToken;
      } catch (error) {
        if (!(error instanceof HttpErrorResponse && error.status === 401)) {
          throw error;
        }
      }
    }
    // No navigation here: route guards await this, so navigating would deadlock.
    this.clear();
    return null;
  }

  private post<T>(path: string, body: object): Promise<T> {
    return firstValueFrom(this.http.post<T>(`${API_URL}${path}`, body, { timeout: TIMEOUT }));
  }

  private store({ accessToken, refreshToken }: Tokens): void {
    localStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
    localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
    this.token.set(accessToken);
  }

  private clear(): void {
    this.token.set(null);
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    localStorage.removeItem(SESSION_KEY);
  }

  // Serializes token changes across tabs.
  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    return navigator.locks ? await navigator.locks.request('notes.auth', task) : task();
  }
}

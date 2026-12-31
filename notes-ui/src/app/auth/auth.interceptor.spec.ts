import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '../config';
import { authInterceptor } from './auth.interceptor';
import { ACCESS_TOKEN_KEY, AuthService, REFRESH_TOKEN_KEY } from './auth.service';

const tick = () => new Promise((resolve) => setTimeout(resolve));
const unauthorized = { status: 401, statusText: 'Unauthorized' };

describe('token refresh', () => {
  let http: HttpClient;
  let backend: HttpTestingController;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(REFRESH_TOKEN_KEY, 'r1');
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'login', children: [] }]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('refreshes once for concurrent 401s and retries both requests', async () => {
    const results = Promise.all([
      firstValueFrom(http.get(`${API_URL}/notes`)),
      firstValueFrom(http.get(`${API_URL}/me`)),
    ]);
    backend.expectOne(`${API_URL}/notes`).flush(null, unauthorized);
    backend.expectOne(`${API_URL}/me`).flush(null, unauthorized);
    await tick();

    const refresh = backend.expectOne(`${API_URL}/auth/token/refresh`);
    expect(refresh.request.body).toEqual({ refreshToken: 'r1' });
    refresh.flush({ accessToken: 'a2', refreshToken: 'r2' });
    await tick();

    for (const path of ['notes', 'me']) {
      const retry = backend.expectOne(`${API_URL}/${path}`);
      expect(retry.request.headers.get('Authorization')).toBe('Bearer a2');
      retry.flush(path);
    }
    expect(await results).toEqual(['notes', 'me']);
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBe('r2');
  });

  it('uses a stored access token after a reload, and follows updates from other tabs', async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, 'a1');
    const send = (expected: string) => {
      http.get(`${API_URL}/notes`).subscribe();
      const request = backend.expectOne(`${API_URL}/notes`);
      expect(request.request.headers.get('Authorization')).toBe(`Bearer ${expected}`);
      request.flush([]);
    };

    send('a1');
    window.dispatchEvent(new StorageEvent('storage', { key: ACCESS_TOKEN_KEY, newValue: 'a2' }));
    send('a2');
  });

  it('does not refresh again for a late 401 from an already replaced token', async () => {
    const result = firstValueFrom(http.get(`${API_URL}/notes`));
    const late = backend.expectOne(`${API_URL}/notes`);

    const refreshed = TestBed.inject(AuthService).refresh(null);
    await tick();
    backend
      .expectOne(`${API_URL}/auth/token/refresh`)
      .flush({ accessToken: 'a2', refreshToken: 'r2' });
    await refreshed;

    late.flush(null, unauthorized);
    await tick();
    backend.expectOne(`${API_URL}/notes`).flush('ok');
    expect(await result).toBe('ok');
  });

  it.each([
    { status: 401, kept: null },
    { status: 500, kept: 'r1' },
  ])('after a $status from refresh the stored token is $kept', async ({ status, kept }) => {
    const result = firstValueFrom(http.get(`${API_URL}/notes`)).catch((error) => error.status);
    backend.expectOne(`${API_URL}/notes`).flush(null, unauthorized);
    await tick();
    backend.expectOne(`${API_URL}/auth/token/refresh`).flush(null, { status, statusText: 'Error' });

    expect(await result).toBe(status);
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBe(kept);
  });
});

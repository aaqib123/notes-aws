import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from './auth.service';

export const authGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  if (auth.isAuthenticated()) {
    return true;
  }
  try {
    return (await auth.refresh(null)) ? true : router.parseUrl('/login');
  } catch {
    // The API is unreachable but the session may be fine: let the page show the error.
    return true;
  }
};

export const guestGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  if (auth.isAuthenticated()) {
    return router.parseUrl('/notes');
  }
  try {
    return (await auth.refresh(null)) ? router.parseUrl('/notes') : true;
  } catch {
    return true;
  }
};

import { Routes } from '@angular/router';
import { authGuard, guestGuard } from './auth/auth.guards';
import { Login } from './auth/login';
import { Notes } from './notes/notes';

export const routes: Routes = [
  { path: 'login', component: Login, canActivate: [guestGuard] },
  { path: 'notes', component: Notes, canActivate: [authGuard] },
  { path: '**', redirectTo: 'notes' },
];

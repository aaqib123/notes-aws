import { Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { errorMessage } from '../error-message';
import { AuthService } from './auth.service';

@Component({
  selector: 'app-login',
  imports: [ReactiveFormsModule],
  template: `
    <h1>{{ signingUp() ? 'Create account' : 'Sign in' }}</h1>

    <form [formGroup]="form" (ngSubmit)="submit()">
      <label>
        Email
        <input type="email" formControlName="email" autocomplete="username" />
      </label>
      <label>
        Password
        <input
          type="password"
          formControlName="password"
          [autocomplete]="signingUp() ? 'new-password' : 'current-password'"
        />
      </label>
      @if (signingUp()) {
        <small>12 to 128 characters.</small>
      }
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      <button type="submit" [disabled]="form.invalid || busy()">
        {{ signingUp() ? 'Sign up' : 'Sign in' }}
      </button>
    </form>

    <button type="button" class="link" (click)="toggleMode()">
      {{ signingUp() ? 'I already have an account' : 'Create an account' }}
    </button>
  `,
})
export class Login {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  protected readonly signingUp = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', [Validators.required, Validators.maxLength(128)]],
  });

  protected toggleMode(): void {
    this.signingUp.update((value) => !value);
    this.error.set('');
    // The minimum applies to new passwords only, as in the API.
    const rules = [Validators.required, Validators.maxLength(128)];
    const password = this.form.controls.password;
    password.setValidators(this.signingUp() ? [...rules, Validators.minLength(12)] : rules);
    password.updateValueAndValidity();
  }

  protected async submit(): Promise<void> {
    if (this.form.invalid || this.busy()) {
      return;
    }
    this.busy.set(true);
    this.error.set('');
    const { email, password } = this.form.getRawValue();
    try {
      await (this.signingUp()
        ? this.auth.signUp(email, password)
        : this.auth.signIn(email, password));
      await this.router.navigate(['/notes']);
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}

import { DatePipe } from '@angular/common';
import { Component, OnInit, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../error-message';
import { Note, NotesApi, PAGE_SIZE } from './notes.api';

@Component({
  selector: 'app-notes',
  imports: [ReactiveFormsModule, DatePipe],
  template: `
    <header>
      <h1>Notes</h1>
      <span>{{ email() }}</span>
      <button type="button" (click)="signOut()">Sign out</button>
    </header>

    <form [formGroup]="form" (ngSubmit)="save()">
      <label>
        Title
        <input formControlName="title" maxlength="200" />
      </label>
      <label>
        Body
        <textarea formControlName="body" rows="4" maxlength="10000"></textarea>
      </label>
      <div class="actions">
        <button type="submit" [disabled]="form.invalid || busy()">
          {{ editingId() ? 'Save changes' : 'Add note' }}
        </button>
        @if (editingId()) {
          <button type="button" (click)="resetForm()">Cancel</button>
        }
      </div>
    </form>

    @if (error()) {
      <p class="error" role="alert">
        {{ error() }}
        @if (loadFailed()) {
          <button type="button" (click)="load()">Retry</button>
        }
      </p>
    }

    <ul>
      @for (note of notes(); track note.id) {
        <li>
          <h2>{{ note.title }}</h2>
          <p class="body">{{ note.body }}</p>
          <small>Updated {{ note.updatedAt | date: 'medium' }}</small>
          <div class="actions">
            <button type="button" (click)="edit(note)" [disabled]="busy()">Edit</button>
            <button type="button" (click)="remove(note)" [disabled]="busy()">Delete</button>
          </div>
        </li>
      } @empty {
        @if (!loading() && !loadFailed()) {
          <li>No notes yet.</li>
        }
      }
    </ul>

    @if (loading()) {
      <p>Loading…</p>
    } @else if (hasMore()) {
      <button type="button" (click)="load()">Load more</button>
    }
  `,
})
export class Notes implements OnInit {
  private readonly api = inject(NotesApi);
  private readonly auth = inject(AuthService);

  protected readonly notes = signal<Note[]>([]);
  protected readonly email = signal('');
  protected readonly editingId = signal<string | null>(null);
  protected readonly loading = signal(false);
  protected readonly loadFailed = signal(false);
  protected readonly hasMore = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly form = inject(NonNullableFormBuilder).group({
    title: ['', [Validators.required, Validators.pattern(/\S/)]],
    body: [''],
  });

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    this.loading.set(true);
    this.loadFailed.set(false);
    this.error.set('');
    try {
      if (!this.email()) {
        this.email.set((await firstValueFrom(this.api.me())).email);
      }
      const page = await firstValueFrom(this.api.list(this.notes().length));
      // A note added elsewhere shifts the offsets, so a page can repeat one.
      this.notes.update((notes) => [
        ...notes,
        ...page.filter((note) => !notes.some((existing) => existing.id === note.id)),
      ]);
      this.hasMore.set(page.length === PAGE_SIZE);
    } catch (error) {
      this.loadFailed.set(true);
      this.error.set(errorMessage(error));
    } finally {
      this.loading.set(false);
    }
  }

  protected edit(note: Note): void {
    this.editingId.set(note.id);
    this.form.setValue({ title: note.title, body: note.body });
  }

  protected resetForm(): void {
    this.editingId.set(null);
    this.form.reset();
  }

  protected async save(): Promise<void> {
    if (this.form.invalid || this.busy()) {
      return;
    }
    const id = this.editingId();
    const input = this.form.getRawValue();
    await this.run(async () => {
      if (id) {
        const saved = await firstValueFrom(this.api.update(id, input));
        this.notes.update((notes) => notes.map((note) => (note.id === id ? saved : note)));
      } else {
        const created = await firstValueFrom(this.api.create(input));
        this.notes.update((notes) => [created, ...notes]);
      }
      this.resetForm();
    });
  }

  protected async remove(note: Note): Promise<void> {
    if (!confirm(`Delete "${note.title}"?`)) {
      return;
    }
    await this.run(async () => {
      await firstValueFrom(this.api.remove(note.id));
      this.notes.update((notes) => notes.filter((existing) => existing.id !== note.id));
      if (this.editingId() === note.id) {
        this.resetForm();
      }
    });
  }

  protected signOut(): Promise<void> {
    return this.auth.signOut();
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    this.loadFailed.set(false);
    this.error.set('');
    try {
      await action();
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}

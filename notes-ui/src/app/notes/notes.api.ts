import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { API_URL } from '../config';

export interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export type NoteInput = Pick<Note, 'title' | 'body'>;

export const PAGE_SIZE = 20;

@Injectable({ providedIn: 'root' })
export class NotesApi {
  private readonly http = inject(HttpClient);
  private readonly url = `${API_URL}/notes`;

  list(offset: number) {
    return this.http.get<Note[]>(this.url, { params: { limit: PAGE_SIZE, offset } });
  }

  create(input: NoteInput) {
    return this.http.post<Note>(this.url, input);
  }

  update(id: string, input: NoteInput) {
    return this.http.patch<Note>(`${this.url}/${id}`, input);
  }

  remove(id: string) {
    return this.http.delete<void>(`${this.url}/${id}`);
  }

  me() {
    return this.http.get<{ email: string }>(`${API_URL}/me`);
  }
}

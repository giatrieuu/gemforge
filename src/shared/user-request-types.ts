/**
 * Zero-dependency constants and types for user-run steps (#1695), kept separate from
 * `user-requests.ts` so renderer bundles do not pull in `zod`.
 */
export const USER_REQUEST_LIMITS = Object.freeze({
  /** UTF-8 bytes; the whole command is shown, never cut. */
  commandBytes: 8 * 1024,
  purpose: 300,
  constraints: 300,
  expected: 10,
  expectedPath: 500,
  /** Open requests per chat. */
  open: 20,
  /** Kept per chat, answered ones included; the oldest answered go first. */
  kept: 60
});

export const USER_REQUEST_ID = /\bur_[a-z0-9]{12}\b/;

export type UserRequestState = 'open' | 'done' | 'skipped';

export interface UserRequestExpectedFile {
  /** As ChatGPT wrote it, shown to the person. */
  path: string;
  /** Native path inside an approved folder; absent when it could not be placed there. */
  real?: string;
}

export interface UserRequest {
  id: string;
  command: string;
  /** The folder in the form the person types: a native path, or the server and its path. */
  folder: string;
  /** A server (SSH) folder: the app cannot look for its files. */
  remote: boolean;
  purpose: string;
  expected: UserRequestExpectedFile[];
  constraints?: string;
  state: UserRequestState;
  createdAt: number;
  answeredAt?: number;
  /** The ChatGPT chat that asked; a later chat of the same session (Compact & Resume) may check it. */
  conversationId: string;
}

/** What the app found for one expected file, read when asked; nothing inside the file is read. */
export interface UserRequestFound {
  path: string;
  state: 'found' | 'missing' | 'unchecked';
  size?: number;
  modifiedAt?: number;
}

/**
 * A request as the app window shows it. A sub-agent's open step also shows in its main chat's list
 * (#1695), with the session it belongs to and that chat's title.
 */
export interface UserRequestView extends UserRequest {
  found: UserRequestFound[];
  from?: { sessionId: string; title: string };
}

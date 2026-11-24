/**
 * Per-project durable memory: one small Markdown file a project's chats read and update.
 *
 * It lives outside every approved folder, in `<userData>/project-memory/<projectId>/MEMORY.md`,
 * and the model reaches it through one virtual path, `/memory/MEMORY.md`, with the tools it
 * already has (`read`, `apply_patch`). No new tool, no schema change. Which project's file a call
 * names is decided by the calling chat's bound project, never by text the model supplies, so one
 * project's chat cannot read or write another project's memory.
 *
 * The file is bounded (16 KB) and passed through the secret redactor on every write, because its
 * contents are injected into later prompts.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rawPromises as fs } from './rawfs.js';
import { SandboxError, type Resolved } from './sandbox.js';
import { redactSecretText } from './redaction.js';
import { getSession } from './session/store.js';
import { getProject } from './projects.js';
import type { ProjectMemoryView } from '../shared/types.js';

export const MAX_PROJECT_MEMORY_BYTES = 16_384;
export const MAX_PROJECT_MEMORY_PROMPT_CHARS = 3_000;
export const PROJECT_MEMORY_VIRTUAL_PATH = '/memory/MEMORY.md';
export const PROJECT_MEMORY_ROOT_NAME = 'memory';
const MEMORY_FILE = 'MEMORY.md';
const MEMORY_DIR = 'project-memory';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let userDataOverride: string | null = null;

/** Where `<userData>` is. Main wires it at startup; tests point it at a temp folder. */
export function initProjectMemoryPath(userDataDir: string | null): void {
  userDataOverride = userDataDir;
}

async function userDataPath(): Promise<string> {
  if (userDataOverride) return userDataOverride;
  const electron = await import('electron') as unknown as { app?: { getPath(name: string): string }; default?: { app?: { getPath(name: string): string } } };
  const app = electron.app ?? electron.default?.app;
  if (!app?.getPath) throw new Error('Project memory is unavailable: the app data folder is unknown');
  return app.getPath('userData');
}

/** `<userData>/project-memory`, the only folder project memory ever touches. */
export async function projectMemoryBase(): Promise<string> {
  return path.join(await userDataPath(), MEMORY_DIR);
}

function checkProjectId(projectId: string): string {
  if (typeof projectId !== 'string' || !UUID.test(projectId)) throw new SandboxError('Project memory needs a valid project id');
  return projectId.toLowerCase();
}

async function memoryDir(projectId: string): Promise<string> {
  return path.join(await projectMemoryBase(), checkProjectId(projectId));
}

function normalizeVirtual(requested: string): string {
  const trimmed = requested.trim();
  return process.platform === 'win32' ? trimmed.replace(/\\/g, '/') : trimmed;
}

/** Exactly `/memory`, `/memory/` or `/memory/MEMORY.md`. */
export function isProjectMemoryVirtualPath(requested: string): boolean {
  if (typeof requested !== 'string') return false;
  return /^\/memory(?:\/|\/MEMORY\.md)?$/i.test(normalizeVirtual(requested));
}

/** Anything under `/memory`: what the resolver owns, so a wrong name gets a clear refusal. */
export function isProjectMemoryNamespace(requested: string): boolean {
  if (typeof requested !== 'string') return false;
  return /^\/memory(?:\/|$)/i.test(normalizeVirtual(requested));
}

/** Strips NUL, redacts secrets. Never changes anything else. */
function cleanContent(content: string): { text: string; redacted: boolean } {
  const withoutNul = content.replace(/\0/g, '');
  const text = redactSecretText(withoutNul);
  return { text, redacted: text !== withoutNul };
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function tooLarge(bytes: number): SandboxError {
  return new SandboxError(
    `PROJECT_MEMORY_TOO_LARGE: ${PROJECT_MEMORY_VIRTUAL_PATH} would be ${bytes} bytes; the limit is ${MAX_PROJECT_MEMORY_BYTES}. ` +
      'Keep only durable conventions and remove stale notes.'
  );
}

/**
 * Resolves `/memory` or `/memory/MEMORY.md` for the calling chat's bound project.
 * The synthetic root `memory` maps to that project's own memory folder and nothing else.
 */
export async function resolveProjectMemoryForSession(
  requested: string,
  sessionId: string | null,
  options: { allowMissing?: boolean } = {}
): Promise<Resolved> {
  if (!isProjectMemoryVirtualPath(requested)) {
    throw new SandboxError(`Not found: ${requested}. /memory holds only ${PROJECT_MEMORY_VIRTUAL_PATH}, this project's memory file.`);
  }
  const session = sessionId ? await getSession(sessionId).catch(() => null) : null;
  const project = session?.projectId ? await getProject(session.projectId).catch(() => null) : null;
  if (!project) {
    throw new SandboxError(`${PROJECT_MEMORY_VIRTUAL_PATH} belongs to a project, and this chat has no project. Select a project for this chat to use project memory.`);
  }
  const dir = await memoryDir(project.id);
  await fs.mkdir(dir, { recursive: true });
  const dirReal = await fs.realpath(dir);
  const root = { name: PROJECT_MEMORY_ROOT_NAME, path: dirReal };
  const wantsFile = /MEMORY\.md$/i.test(normalizeVirtual(requested));
  if (!wantsFile) return { real: dirReal, virtual: `/${PROJECT_MEMORY_ROOT_NAME}`, root };
  const file = path.join(dirReal, MEMORY_FILE);
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) {
    if (!options.allowMissing) throw new SandboxError(`Not found: ${PROJECT_MEMORY_VIRTUAL_PATH}. This project has no memory yet; create it with apply_patch (*** Add File: ${PROJECT_MEMORY_VIRTUAL_PATH}).`);
  } else if (!stat.isFile()) {
    // A link or folder planted here could point the memory file anywhere.
    throw new SandboxError(`${PROJECT_MEMORY_VIRTUAL_PATH} must be a regular file`);
  }
  return { real: file, virtual: PROJECT_MEMORY_VIRTUAL_PATH, root };
}

export async function readProjectMemory(projectId: string): Promise<ProjectMemoryView> {
  const id = checkProjectId(projectId);
  const file = path.join(await memoryDir(id), MEMORY_FILE);
  try {
    const [content, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
    return { projectId: id, content, updatedAt: stat.mtimeMs, byteLength: Buffer.byteLength(content, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { projectId: id, content: '', updatedAt: null, byteLength: 0 };
  }
}

export async function writeProjectMemory(projectId: string, content: string): Promise<ProjectMemoryView> {
  const id = checkProjectId(projectId);
  if (typeof content !== 'string') throw new SandboxError('Project memory must be text');
  const { text } = cleanContent(content);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_PROJECT_MEMORY_BYTES) throw tooLarge(bytes);
  await atomicWrite(path.join(await memoryDir(id), MEMORY_FILE), text);
  return readProjectMemory(id);
}

/** True for a real path that is some project's memory file. */
export async function isProjectMemoryRealPath(realPath: string): Promise<boolean> {
  const base = await projectMemoryBase();
  const baseReal = await fs.realpath(base).catch(() => path.resolve(base));
  const relative = path.relative(baseReal, path.resolve(realPath));
  const parts = relative.split(/[\\/]+/);
  return !path.isAbsolute(relative) && parts.length === 2 && UUID.test(parts[0]!) && parts[1]!.toLowerCase() === MEMORY_FILE.toLowerCase();
}

/**
 * Re-applies the memory rules after a patch wrote the file directly: NUL stripped, secrets
 * redacted, at most 16 KB. An oversized result is put back to `previous` (or removed when the
 * file did not exist before) and refused. A path outside project memory is left alone.
 */
export async function sanitizeProjectMemoryFile(realPath: string, previous?: string | null): Promise<{ redacted: boolean }> {
  if (!(await isProjectMemoryRealPath(realPath))) return { redacted: false };
  let current: string;
  try { current = await fs.readFile(realPath, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { redacted: false };
    throw error;
  }
  const { text, redacted } = cleanContent(current);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_PROJECT_MEMORY_BYTES) {
    if (previous === undefined || previous === null) await fs.rm(realPath, { force: true });
    else await atomicWrite(realPath, previous);
    throw tooLarge(bytes);
  }
  if (text !== current) await atomicWrite(realPath, text);
  return { redacted };
}

/** The compact block a project chat's prompt carries about its memory. */
export function formatProjectMemoryPrompt(content: string, exists: boolean): string {
  const body = (content ?? '').replace(/\0/g, '').trim();
  const rules = `Keep it under ${MAX_PROJECT_MEMORY_BYTES / 1024} KB, concise and current; never store secrets or repeat AGENTS.md.`;
  if (!exists || body === '') {
    return [
      `## Project memory (${PROJECT_MEMORY_VIRTUAL_PATH})`,
      'This project has no memory yet. When you learn a durable repo convention (build/test commands, layout, gotchas) that AGENTS.md does not already say,',
      `record it with apply_patch (*** Add File: ${PROJECT_MEMORY_VIRTUAL_PATH}). ${rules}`
    ].join('\n');
  }
  const clipped = body.length > MAX_PROJECT_MEMORY_PROMPT_CHARS
    ? `${body.slice(0, MAX_PROJECT_MEMORY_PROMPT_CHARS)}\n… (truncated; read ${PROJECT_MEMORY_VIRTUAL_PATH} for the rest)`
    : body;
  return [
    `## Project memory (${PROJECT_MEMORY_VIRTUAL_PATH})`,
    'Durable notes from earlier chats of this project:',
    '<project-memory>',
    clipped,
    '</project-memory>',
    `Update it with apply_patch on ${PROJECT_MEMORY_VIRTUAL_PATH} when a lasting convention changes. ${rules}`
  ].join('\n');
}

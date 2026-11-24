/**
 * Project Lock: an unattended-safety fence that keeps file and command tools inside the chat's
 * own project.
 *
 * With `ui.projectLock` on, a chat may write only inside its bound project (or its isolated worker
 * checkout), may read that plus the project's related folders, and its commands are checked
 * lexically for host-wide damage and for paths that leave the project. The sandbox's approved-root
 * checks still run underneath; this only narrows them.
 *
 * The command check is a fence against accidents, not a parser of every shell: it refuses what it
 * recognises as leaving the project and lets ordinary in-project work (npm, node, git, rg, pytest,
 * cargo…) through untouched.
 */
import os from 'node:os';
import path from 'node:path';
import { getConfig } from './config.js';
import { nativePathIdentity, resolvePath, SandboxError } from './sandbox.js';
import { getProject, getSessionProject, relatedFolderViews } from './projects.js';
import { getSession } from './session/store.js';
import { locateRipgrep } from './ripgrep.js';

export const PROJECT_LOCK_NO_PROJECT =
  'PROJECT_LOCK_ACTIVE: Project Lock is on, and this chat has no bound project. Select a project for this chat (or turn off Project Lock) before accessing files or running commands.';

export function projectLockEnabled(): boolean {
  return getConfig().ui.projectLock === true;
}

/** Whether `childReal` is `parentReal` or inside it, compared as this computer compares paths. */
export function isPathInsideDir(childReal: string, parentReal: string): boolean {
  const child = nativePathIdentity(childReal);
  const parent = nativePathIdentity(parentReal);
  if (child === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

export interface ProjectLockScope {
  writeRootReal: string;
  writeRootVirtual: string;
  readRootsReal: string[];
  /** The same read roots with their virtual paths, for tools that search every readable folder. */
  readRoots: Array<{ real: string; virtual: string }>;
}

export async function resolveProjectLockScope(
  sessionId: string | null,
  workerWorkspace: { real: string; virtual: string } | null
): Promise<ProjectLockScope> {
  if (workerWorkspace) {
    const readRoots = [{ real: workerWorkspace.real, virtual: workerWorkspace.virtual }];
    const project = sessionId ? await getSessionProject(sessionId).catch(() => null) : null;
    if (project && !readRoots.some(root => isPathInsideDir(project.real, root.real) && isPathInsideDir(root.real, project.real))) readRoots.push(project);
    return { writeRootReal: workerWorkspace.real, writeRootVirtual: workerWorkspace.virtual, readRootsReal: readRoots.map(root => root.real), readRoots };
  }
  if (!sessionId) throw new SandboxError(PROJECT_LOCK_NO_PROJECT);
  let project: { virtual: string; real: string } | null;
  try { project = await getSessionProject(sessionId); }
  catch (error) {
    throw new SandboxError(`PROJECT_LOCK_ACTIVE: Project Lock is on, and this chat's project folder is unavailable (${error instanceof Error ? error.message : String(error)}). Fix the project folder or turn off Project Lock.`);
  }
  if (!project) throw new SandboxError(PROJECT_LOCK_NO_PROJECT);
  const readRoots = [{ real: project.real, virtual: project.virtual }];
  const session = await getSession(sessionId).catch(() => null);
  const record = session?.projectId ? await getProject(session.projectId).catch(() => null) : null;
  if (record?.relatedFolders?.length) {
    for (const view of await relatedFolderViews(record).catch(() => [])) {
      if (!view.available || !view.virtual) continue;
      // Local related folders only: resolvePath without `remote` refuses a server folder.
      const resolved = await resolvePath(getConfig().roots, view.virtual).catch(() => null);
      if (resolved && !readRoots.some(root => isPathInsideDir(resolved.real, root.real))) readRoots.push({ real: resolved.real, virtual: resolved.virtual });
    }
  }
  return { writeRootReal: project.real, writeRootVirtual: project.virtual, readRootsReal: readRoots.map(root => root.real), readRoots };
}

// ------------------------------------------------------------------ command check

export type ProjectLockVerdict = { allowed: true } | { allowed: false; commandIndex: number; reason: string };

type PathApi = typeof path.win32;

function pathStyle(lockedDirReal: string): PathApi {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(lockedDirReal) ? path.win32 : path.posix;
}

function insideWith(api: PathApi, child: string, parent: string): boolean {
  const fold = (value: string): string => api === path.win32 ? value.toLowerCase() : value;
  const c = fold(api.resolve(child));
  const p = fold(api.resolve(parent));
  if (c === p) return true;
  return c.startsWith(p.endsWith(api.sep) ? p : p + api.sep);
}

interface Outside {
  /** Temp folders and null devices: any word may name them. */
  anywhere: string[];
  /** Where shells and tools are installed: only a word in program position may name them. */
  tools: string[];
}

/** Folders outside the project a command may still name. */
function allowedOutside(api: PathApi): Outside {
  const anywhere: string[] = [];
  const tools: string[] = [];
  const add = (list: string[], value: string | undefined | null): void => { if (value) list.push(value); };
  add(anywhere, os.tmpdir());
  const ripgrep = locateRipgrep();
  if (ripgrep) add(tools, path.dirname(ripgrep));
  if (api === path.win32) {
    add(anywhere, process.env.TEMP);
    add(anywhere, process.env.TMP);
    add(tools, process.env.ProgramFiles ?? 'C:\\Program Files');
    add(tools, process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)');
    add(tools, process.env.ProgramW6432);
    add(tools, path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell'));
    add(tools, path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'SysWOW64', 'WindowsPowerShell'));
  } else {
    for (const dir of ['/tmp', '/var/tmp', '/dev/null', '/dev/stdout', '/dev/stderr']) add(anywhere, dir);
    add(anywhere, process.env.TMPDIR);
    for (const dir of ['/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin']) add(tools, dir);
  }
  const fits = (dir: string): boolean => api === path.win32 ? /^[A-Za-z]:[\\/]|^\\\\/.test(dir) : dir.startsWith('/');
  return { anywhere: anywhere.filter(fits), tools: tools.filter(fits) };
}

/** Location variables a command may use to name a folder outside the project. */
const LOCATION_VARS = new Set([
  'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC', 'SYSTEMROOT', 'WINDIR',
  'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH', 'ONEDRIVE', 'ONEDRIVECONSUMER', 'ONEDRIVECOMMERCIAL', 'TEMP', 'TMP', 'TMPDIR',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'
]);

function envValue(name: string): string | undefined {
  const upper = name.toUpperCase();
  if (!LOCATION_VARS.has(upper)) return undefined;
  if (upper === 'HOME') return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
  const key = Object.keys(process.env).find(candidate => candidate.toUpperCase() === upper);
  const value = key ? process.env[key] : undefined;
  if (value) return value;
  return upper === 'USERPROFILE' ? os.homedir() : undefined;
}

/** Expands the location variables and `~` a shell would expand; anything else stays as written. */
function expandLocations(token: string): string {
  let out = token
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_()]*)\}/gi, (whole, name: string) => envValue(name) ?? whole)
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*(?:\(x86\))?)/gi, (whole, name: string) => envValue(name) ?? whole)
    .replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (whole, name: string) => envValue(name) ?? whole)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => envValue(name) ?? whole)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, name: string) => envValue(name) ?? whole);
  if (/^~(?:[\\/]|$)/.test(out)) out = os.homedir() + out.slice(1);
  return out;
}

interface Tokenized { segments: string[][] }

/**
 * Splits a command line into simple commands (at unquoted ; & | newline and brackets) and words,
 * removing quotes. Approximate on purpose: it errs toward seeing more paths, never fewer.
 */
function tokenize(command: string, shellType: string): Tokenized {
  const powershell = shellType === 'powershell';
  const posix = shellType === 'bash' || shellType === 'sh' || shellType === 'zsh';
  const segments: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = (): void => { if (inWord) words.push(word); word = ''; inWord = false; };
  const endSegment = (): void => { endWord(); if (words.length) segments.push(words); words = []; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "'" && shellType !== 'cmd') {
      const close = command.indexOf("'", i + 1);
      word += close === -1 ? command.slice(i + 1) : command.slice(i + 1, close);
      inWord = true;
      i = close === -1 ? command.length : close;
      continue;
    }
    if (ch === '"') {
      inWord = true;
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const escape = (powershell && command[j] === '`') || (posix && command[j] === '\\');
        if (escape && j + 1 < command.length && (command[j + 1] === '"' || command[j + 1] === '`' || command[j + 1] === '\\' || command[j + 1] === '$')) {
          word += command[j + 1];
          j++;
          continue;
        }
        word += command[j];
      }
      i = j;
      continue;
    }
    if (powershell && ch === '`' && i + 1 < command.length) {
      word += command[i + 1];
      inWord = true;
      i++;
      continue;
    }
    if (/[;&|\n\r(){}]/.test(ch)) { endSegment(); continue; }
    if (/\s/.test(ch)) { endWord(); continue; }
    if (ch === '<' || ch === '>') { endWord(); continue; }
    word += ch;
    inWord = true;
  }
  endSegment();
  return { segments };
}

function programName(token: string): string {
  const base = token.replace(/^[&.]+/, '').split(/[\\/]/).pop() ?? '';
  return base.toLowerCase().replace(/\.(?:exe|com|bat|cmd|ps1)$/, '');
}

const ALWAYS_BLOCKED = new Set([
  'shutdown', 'restart-computer', 'stop-computer', 'format-volume', 'clear-disk', 'initialize-disk', 'diskpart', 'bcdedit',
  'wbadmin', 'new-service', 'remove-service', 'set-service', 'stop-service', 'remove-partition', 'register-scheduledtask',
  'unregister-scheduledtask', 'logoff', 'poweroff', 'reboot', 'halt', 'mkfs'
]);

/** Programs whose arguments are themselves a command. */
const WRAPPERS = new Set([
  'sudo', 'doas', 'env', 'time', 'nohup', 'exec', 'command', 'builtin', 'call', 'start', 'start-process', 'saps',
  'invoke-expression', 'iex', 'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'zsh', 'wsl', 'xargs', 'runas'
]);

const CD_COMMANDS = new Set(['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location']);

function destructiveReason(words: readonly string[]): string | null {
  const program = programName(words[0] ?? '');
  const args = words.slice(1);
  const lower = args.map(arg => arg.toLowerCase());
  if (ALWAYS_BLOCKED.has(program) || program.startsWith('mkfs.')) return `${words[0]} changes the computer itself`;
  if (program === 'format' && args.some(arg => /^[A-Za-z]:/.test(arg))) return 'format erases a drive';
  if (program === 'cipher' && lower.some(arg => arg.startsWith('/w'))) return 'cipher /w wipes free space on a drive';
  if (program === 'reg' && ['add', 'delete', 'import', 'restore', 'load', 'unload', 'copy'].includes(lower[0] ?? '')) return `reg ${lower[0]} changes the Windows registry`;
  if (program === 'sc' && ['create', 'delete', 'config', 'stop', 'failure', 'sdset'].includes(lower[0] ?? '')) return `sc ${lower[0]} changes a Windows service`;
  if (program === 'schtasks' && lower.some(arg => /^[/-](?:create|delete|change)$/.test(arg))) return 'schtasks changes scheduled tasks';
  if (program === 'git') {
    let index = 0;
    // Global options before the subcommand; `-C`/`-c` take a value.
    while (index < args.length && args[index]!.startsWith('-')) index += /^-[Cc]$/.test(args[index]!) ? 2 : 1;
    if ((lower[index] ?? '') === 'push') {
      const pushArgs = args.slice(index + 1);
      const forced = pushArgs.some(arg => /^--force(?:-with-lease(?:=.*)?|-if-includes)?$/i.test(arg) || arg === '--mirror' ||
        /^-[a-zA-Z0-9]*f[a-zA-Z0-9]*$/.test(arg) || /^\+[^+]/.test(arg));
      if (forced) return 'git push --force rewrites the remote history';
    }
  }
  return null;
}

/** `-e`, `-en`, `-enc` … `-EncodedCommand`, and `-ec`: every spelling PowerShell accepts. */
const ENCODED_SWITCH = /^[-/](?:e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?|ec)$/i;
const SHELLS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh']);
/** Switches that make a shell run something instead of opening a prompt. */
const SHELL_RUN_SWITCH = /^[-/](?:c|k|command|file|f|e|ec|enc\w*)$/i;

/** Strings inside a word that name a place: drive paths, UNC paths, root-relative paths. */
function absoluteCandidates(word: string, api: PathApi, shellType: string): string[] {
  const found: string[] = [];
  if (api === path.win32) {
    const starts: number[] = [];
    for (const match of word.matchAll(/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g)) starts.push(match.index!);
    starts.forEach((start, n) => {
      const piece = word.slice(start, starts[n + 1] ?? word.length).split(/[;,|]/)[0]!.trim();
      found.push(piece);
    });
    const tail = word.includes('=') ? word.slice(word.indexOf('=') + 1) : word;
    for (const candidate of new Set([word, tail])) {
      if (/^(?:\\\\|\/\/)[^\\/]/.test(candidate)) found.push(candidate);
      else if (/^\\(?!\\)/.test(candidate) || candidate === '/' ) found.push(candidate);
      else if (shellType !== 'powershell' && shellType !== 'cmd' && /^\/(?:mnt\/)?[A-Za-z](?:\/|$)/.test(candidate)) {
        const match = /^\/(?:mnt\/)?([A-Za-z])(\/.*)?$/.exec(candidate)!;
        found.push(`${match[1]}:\\${(match[2] ?? '').replace(/^\//, '')}`);
      }
    }
  } else {
    const tail = word.includes('=') ? word.slice(word.indexOf('=') + 1) : word;
    for (const candidate of new Set([word, tail])) if (/^\//.test(candidate)) found.push(candidate);
  }
  return found;
}

function hasParentSegment(candidate: string): boolean {
  return candidate.split(/[\\/]+/).some(segment => segment === '..');
}

interface CheckState { cwd: string }

/**
 * The spellings of one word a shell may treat as a path: as written, after `name=`, after a
 * PowerShell `-Name:` parameter prefix, and after a provider prefix (`FileSystem::`,
 * `Microsoft.PowerShell.Core\FileSystem::`). Location variables and `~` are expanded in each.
 */
function wordVariants(word: string): string[] {
  const out = new Set<string>();
  const queue = [word];
  while (queue.length) {
    const next = queue.shift()!;
    if (out.has(next)) continue;
    out.add(next);
    if (next.includes('=')) queue.push(next.slice(next.indexOf('=') + 1));
    const parameter = /^[-/][A-Za-z0-9_-]+:(?!:)(.+)$/.exec(next);
    if (parameter) queue.push(parameter[1]!);
    const provider = /^(?:[A-Za-z0-9.]+\\)?[A-Za-z]+::(.+)$/.exec(next);
    if (provider) queue.push(provider[1]!);
  }
  return [...out].map(expandLocations);
}

function placeReason(
  word: string,
  api: PathApi,
  shellType: string,
  lockedDir: string,
  outside: Outside,
  state: CheckState,
  programPosition: boolean
): string | null {
  if (/\[(?:System\.)?Environment\]::(?:GetFolderPath|GetEnvironmentVariable)/i.test(word)) return 'it names a folder outside the project';
  const allowed = programPosition ? [...outside.anywhere, ...outside.tools] : outside.anywhere;
  const allowedPlace = (target: string): boolean => insideWith(api, target, lockedDir) || allowed.some(dir => insideWith(api, target, dir));
  for (const variant of wordVariants(word)) {
    if (/^(?:HKLM|HKCU|HKCR|HKU|HKCC|Registry):/i.test(variant) || /(?:^|\\|::)Registry::/i.test(variant)) return `${word} is the Windows registry`;
    if (api === path.win32) {
      const drive = /^([A-Za-z]):(?![\\/])/.exec(variant);
      if (drive && drive[1]!.toLowerCase() !== lockedDir[0]!.toLowerCase()) return `${word} is on another drive`;
    }
    const absolute = absoluteCandidates(variant, api, shellType);
    // Win32 resolves a root-relative `\Windows` (or `/`) against the project's own drive.
    for (const candidate of absolute) if (!allowedPlace(api.resolve(lockedDir, candidate))) return `${word} is outside the project folder`;
    if (!absolute.length && hasParentSegment(variant) && !allowedPlace(api.resolve(state.cwd, variant))) return `${word} leaves the project folder`;
  }
  return null;
}

/** Indexes of the words that name a program: the first, and the first non-switch after each wrapper. */
function programPositions(words: readonly string[], start: number): Set<number> {
  const positions = new Set<number>();
  let index = start;
  while (index < words.length) {
    positions.add(index);
    if (!WRAPPERS.has(programName(words[index]!))) break;
    index++;
    while (index < words.length && /^[-/]/.test(words[index]!)) index++;
  }
  return positions;
}

function segmentReason(
  words: readonly string[],
  shellType: string,
  api: PathApi,
  lockedDir: string,
  outside: Outside,
  state: CheckState,
  depth: number
): string | null {
  // Leading `VAR=value` assignments run nothing by themselves.
  let start = 0;
  while (start < words.length - 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!)) start++;
  const command = words.slice(start);
  const destructive = destructiveReason(command);
  if (destructive) return destructive;
  const program = programName(command[0] ?? '');
  // An encoded script cannot be read, wherever PowerShell appears in the line (Start-Process, -ArgumentList…).
  const pieces = words.flatMap(word => word.split(/[\s,]+/)).filter(Boolean);
  if (pieces.some(piece => programName(piece) === 'powershell' || programName(piece) === 'pwsh') && pieces.some(piece => ENCODED_SWITCH.test(piece))) {
    return 'an encoded PowerShell command cannot be checked';
  }
  // A shell with nothing to run opens a prompt whose later input this check never sees.
  if (SHELLS.has(program) && !command.slice(1).some(arg => SHELL_RUN_SWITCH.test(arg) || !/^[-/]/.test(arg))) {
    return `${command[0]} with nothing to run opens an interactive shell`;
  }
  const positions = programPositions(words, start);
  for (const [index, word] of words.entries()) {
    const reason = placeReason(word, api, shellType, lockedDir, outside, state, positions.has(index));
    if (reason) return reason;
  }
  if (CD_COMMANDS.has(program)) {
    const target = command.slice(1).find(arg => !/^-(?:Path|LiteralPath|PassThru|StackName)$/i.test(arg) && !/^\/d$/i.test(arg));
    if (target === undefined) {
      if (shellType === 'bash' || shellType === 'sh' || shellType === 'zsh') return 'cd with no folder goes to the home folder, outside the project';
    } else if (target !== '-') {
      const expanded = wordVariants(target).at(-1)!;
      const next = api.resolve(state.cwd, expanded);
      if (!insideWith(api, next, lockedDir)) return `${program} ${target} leaves the project folder`;
      state.cwd = next;
    }
  }
  if (WRAPPERS.has(program) && depth < 3) {
    const rest = command.slice(1);
    const inner: string[] = rest.filter(arg => /\s|;/.test(arg));
    const joined = rest.filter(arg => !/^[-/]/.test(arg)).join(' ');
    if (joined) inner.push(joined);
    for (const text of inner) {
      const reason = commandReason(text, innerShell(program, shellType), api, lockedDir, outside, { cwd: state.cwd }, depth + 1);
      if (reason) return reason;
    }
  }
  return null;
}

function innerShell(program: string, outer: string): string {
  if (program === 'powershell' || program === 'pwsh' || program === 'invoke-expression' || program === 'iex') return 'powershell';
  if (program === 'cmd') return 'cmd';
  if (program === 'bash' || program === 'sh' || program === 'zsh' || program === 'wsl') return 'bash';
  return outer;
}

function commandReason(
  command: string,
  shellType: string,
  api: PathApi,
  lockedDir: string,
  outside: Outside,
  state: CheckState,
  depth: number
): string | null {
  for (const words of tokenize(command, shellType).segments) {
    const reason = segmentReason(words, shellType, api, lockedDir, outside, state, depth);
    if (reason) return reason;
  }
  return null;
}

/**
 * Lexical Project Lock check for a command batch. `lockRootReal` is the folder commands must stay
 * in; `initialCwdReal` is where they start (a subfolder of it, by default the folder itself), so
 * `cd ..` from `proj/src` is fine while `cd ..` from `proj` is not. Refuses host-wide damage
 * (power, disks, registry, services, scheduled tasks, forced pushes), interactive or encoded
 * shells, and any path that leaves the folder, except temp and, in program position only,
 * standard tool install folders.
 */
export function evaluateProjectLockCommands(
  commands: readonly string[],
  shellType: string,
  lockRootReal: string,
  initialCwdReal: string = lockRootReal
): ProjectLockVerdict {
  const api = pathStyle(lockRootReal);
  const lockedDir = api.resolve(lockRootReal);
  const startCwd = insideWith(api, initialCwdReal, lockedDir) ? api.resolve(initialCwdReal) : lockedDir;
  const outside = allowedOutside(api);
  for (const [commandIndex, command] of commands.entries()) {
    const reason = commandReason(command, shellType, api, lockedDir, outside, { cwd: startCwd }, 0);
    if (reason) return { allowed: false, commandIndex, reason };
  }
  return { allowed: true };
}

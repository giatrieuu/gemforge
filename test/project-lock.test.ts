import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { emptyEvidence, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import { createRegistrar, resolveCwd, resolveIn, type ToolContext, type ToolResult } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import { addProject, setRelatedFolders } from '../src/main/projects.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import * as sessions from '../src/main/session/store.js';
import { initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { resetWorkspaces } from '../src/main/workspace.js';
import {
  formatProjectMemoryPrompt,
  initProjectMemoryPath,
  isProjectMemoryVirtualPath,
  MAX_PROJECT_MEMORY_BYTES,
  MAX_PROJECT_MEMORY_PROMPT_CHARS,
  readProjectMemory,
  resolveProjectMemoryForSession,
  sanitizeProjectMemoryFile,
  writeProjectMemory
} from '../src/main/project-memory.js';
import { evaluateProjectLockCommands, isPathInsideDir, resolveProjectLockScope } from '../src/main/project-lock.js';
import { DEFAULT_CAPABILITIES, type Root } from '../src/shared/types.js';
import { IS_WINDOWS, makeTempDir, removeTempDir } from './helpers.js';

const SESSION = 'session-project-lock-1';
const LOOSE = 'session-without-project';
const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
let directory: string;
let approved: string;
let shared: string;
let projectReal: string;
let projectId: string;

beforeEach(async () => {
  directory = await makeTempDir('gf-project-lock-');
  await fs.mkdir(path.join(directory, 'approved', 'proj'), { recursive: true });
  await fs.mkdir(path.join(directory, 'approved', 'proj2'), { recursive: true });
  await fs.mkdir(path.join(directory, 'shared'), { recursive: true });
  approved = await validateNewRoot(path.join(directory, 'approved'), []);
  shared = await validateNewRoot(path.join(directory, 'shared'), []);
  projectReal = path.join(approved, 'proj');
  await fs.writeFile(path.join(projectReal, 'app.ts'), 'export const value = 1;\n');
  await fs.writeFile(path.join(approved, 'proj2', 'secret.txt'), 'sibling\n');
  await fs.writeFile(path.join(shared, 'readme.md'), 'shared\n');
  initConfigPath(directory);
  initDurableStore(directory);
  initSessionStore(directory);
  initProjectMemoryPath(path.join(directory, 'userData'));
  resetWorkspaces();
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'approved', path: approved }, { name: 'shared', path: shared }] });
  projectId = (await addProject(projectReal)).id;
  await setRelatedFolders(projectId, [shared]);
  vi.spyOn(sessions, 'getSession').mockImplementation(async id => (id === SESSION ? { id, projectId } as never : null));
});

afterEach(async () => {
  getConfig().ui.projectLock = false;
  vi.restoreAllMocks();
  initProjectMemoryPath(null);
  resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(directory);
});

function call(sessionId: string | null): CallContext {
  return {
    startedAt: Date.now(), transportKey: null, agent: null,
    caller: { transportKey: null, requestId: null, conversationId: sessionId ? `chat-${sessionId}` : null, sessionId },
    outcome: null, evidence: emptyEvidence()
  };
}

function toolContext(roots: Root[] = getConfig().roots): ToolContext {
  return {
    roots, caps: { ...DEFAULT_CAPABILITIES, create: true, edit: true, deleteFile: true, command: true, control: true, clipboardWrite: true },
    readOnly: false, agentTools: false, sessionTools: false, exposedFinishTool: false
  };
}

function tool<I>(name: string, roots?: Root[]): (input: I, sessionId?: string | null) => Promise<ToolResult> {
  const registrar = createRegistrar(null, toolContext(roots), 'core');
  let handler: ((input: I) => Promise<ToolResult>) | undefined;
  registrar.register = ((registered, _config, callback) => {
    if (registered === name) handler = callback as typeof handler;
  }) as typeof registrar.register;
  registerCoreTools(registrar);
  return (input, sessionId = SESSION) => runInCallContext(call(sessionId), () => handler!(input));
}

const text = (result: ToolResult): string => result.content.map(part => ('text' in part ? part.text : '')).join('\n');
const inSession = <T>(fn: () => Promise<T>, sessionId: string | null = SESSION): Promise<T> => runInCallContext(call(sessionId), fn);
const memoryFile = (): string => path.join(directory, 'userData', 'project-memory', projectId, 'MEMORY.md');
const addMemory = (body: string): string => `*** Begin Patch\n*** Add File: /memory/MEMORY.md\n${body.split('\n').map(line => `+${line}`).join('\n')}\n*** End Patch`;

describe('project memory store', () => {
  it('validates project ids and reads an absent memory as empty', async () => {
    await expect(readProjectMemory('../../etc')).rejects.toThrow(/valid project id/);
    await expect(writeProjectMemory('not-a-uuid', 'x')).rejects.toThrow(/valid project id/);
    expect(await readProjectMemory(projectId)).toEqual({ projectId, content: '', updatedAt: null, byteLength: 0 });
  });

  it('writes atomically, strips NUL and redacts secrets', async () => {
    const view = await writeProjectMemory(projectId, `# Conventions\nuse npm test\0\ntoken ${TOKEN}\n`);
    expect(view.content).toBe('# Conventions\nuse npm test\ntoken [redacted]\n');
    expect(view.byteLength).toBe(Buffer.byteLength(view.content));
    expect(typeof view.updatedAt).toBe('number');
    expect(await fs.readFile(memoryFile(), 'utf8')).toBe(view.content);
    expect((await fs.readdir(path.dirname(memoryFile()))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses memory over 16 KB', async () => {
    await expect(writeProjectMemory(projectId, 'x'.repeat(MAX_PROJECT_MEMORY_BYTES + 1))).rejects.toThrow(/PROJECT_MEMORY_TOO_LARGE/);
    expect((await writeProjectMemory(projectId, 'x'.repeat(MAX_PROJECT_MEMORY_BYTES))).byteLength).toBe(MAX_PROJECT_MEMORY_BYTES);
  });

  it('recognises only the exact virtual paths', () => {
    for (const ok of ['/memory', '/memory/', '/memory/MEMORY.md', '  /memory/MEMORY.md  ']) expect(isProjectMemoryVirtualPath(ok)).toBe(true);
    for (const bad of ['/memory/../approved/x', '/memory/other.md', '/memoryx', 'memory/MEMORY.md', '/approved/memory/MEMORY.md']) expect(isProjectMemoryVirtualPath(bad)).toBe(false);
  });

  it('resolves only for a chat with a bound project, and only the memory file', async () => {
    await expect(resolveProjectMemoryForSession('/memory/MEMORY.md', LOOSE)).rejects.toThrow(/has no project/);
    await expect(resolveProjectMemoryForSession('/memory/MEMORY.md', null)).rejects.toThrow(/has no project/);
    await expect(resolveProjectMemoryForSession('/memory/../approved/proj2/secret.txt', SESSION)).rejects.toThrow(/holds only/);
    await expect(resolveProjectMemoryForSession('/memory/notes.md', SESSION)).rejects.toThrow(/holds only/);
    await expect(resolveProjectMemoryForSession('/memory/MEMORY.md', SESSION)).rejects.toThrow(/Not found/);
    const missing = await resolveProjectMemoryForSession('/memory/MEMORY.md', SESSION, { allowMissing: true });
    expect(missing).toMatchObject({ virtual: '/memory/MEMORY.md', root: { name: 'memory' } });
    expect(isPathInsideDir(missing.real, path.join(directory, 'userData', 'project-memory', projectId))).toBe(true);
    expect((await resolveProjectMemoryForSession('/memory', SESSION)).virtual).toBe('/memory');
  });

  it('sanitizes a patched file and puts back an oversized one', async () => {
    await writeProjectMemory(projectId, 'before\n');
    await fs.writeFile(memoryFile(), `after ${TOKEN}\0\n`);
    expect(await sanitizeProjectMemoryFile(memoryFile(), 'before\n')).toEqual({ redacted: true });
    expect(await fs.readFile(memoryFile(), 'utf8')).toBe('after [redacted]\n');
    await fs.writeFile(memoryFile(), 'y'.repeat(MAX_PROJECT_MEMORY_BYTES + 10));
    await expect(sanitizeProjectMemoryFile(memoryFile(), 'before\n')).rejects.toThrow(/PROJECT_MEMORY_TOO_LARGE/);
    expect(await fs.readFile(memoryFile(), 'utf8')).toBe('before\n');
    // A file outside project memory is never touched.
    const outside = path.join(projectReal, 'MEMORY.md');
    await fs.writeFile(outside, `keep ${TOKEN}`);
    expect(await sanitizeProjectMemoryFile(outside)).toEqual({ redacted: false });
    expect(await fs.readFile(outside, 'utf8')).toBe(`keep ${TOKEN}`);
  });

  it('formats a compact prompt block', () => {
    expect(formatProjectMemoryPrompt('', false)).toMatch(/no memory yet[\s\S]*Add File: \/memory\/MEMORY\.md/);
    const block = formatProjectMemoryPrompt('z'.repeat(MAX_PROJECT_MEMORY_PROMPT_CHARS + 500), true);
    expect(block).toContain('<project-memory>');
    expect(block).toContain('truncated');
    expect(block.length).toBeLessThan(MAX_PROJECT_MEMORY_PROMPT_CHARS + 800);
  });
});

describe('project memory through the file tools', () => {
  it('apply_patch creates /memory/MEMORY.md with no approved folder, redacting secrets', async () => {
    const result = await tool<{ patch: string }>('apply_patch', [])({ patch: addMemory(`run npm test\ntoken ${TOKEN}`) });
    expect(result.isError, text(result)).not.toBe(true);
    expect(text(result)).toContain('redacted');
    expect(await fs.readFile(memoryFile(), 'utf8')).toBe('run npm test\ntoken [redacted]\n');
    expect((await inSession(() => resolveIn([], '/memory/MEMORY.md', { access: 'read' }))).real).toBe(memoryFile());
  });

  it('apply_patch updates memory inside a project and reverts an oversized change', async () => {
    const patch = tool<{ patch: string }>('apply_patch');
    expect((await patch({ patch: addMemory('first') })).isError).not.toBe(true);
    const update = await patch({ patch: '*** Begin Patch\n*** Update File: /memory/MEMORY.md\n@@\n-first\n+second\n*** End Patch' });
    expect(update.isError, text(update)).not.toBe(true);
    expect(await fs.readFile(memoryFile(), 'utf8')).toBe('second\n');
    const huge = await patch({ patch: `*** Begin Patch\n*** Update File: /memory/MEMORY.md\n@@\n-second\n+${'w'.repeat(MAX_PROJECT_MEMORY_BYTES + 1)}\n*** End Patch` });
    expect(huge.isError).toBe(true);
    expect(text(huge)).toMatch(/PROJECT_MEMORY_TOO_LARGE/);
    expect(await fs.readFile(memoryFile(), 'utf8')).toBe('second\n');
  });

  it('refuses memory for a chat without a project and never runs commands in it', async () => {
    const result = await tool<{ patch: string }>('apply_patch', [])({ patch: addMemory('x') }, LOOSE);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/has no project/);
    await expect(inSession(() => resolveCwd(toolContext(), '/memory'))).rejects.toThrow(/not a folder commands can run in/);
  });
});

describe('project lock', () => {
  beforeEach(() => { getConfig().ui.projectLock = true; });

  it('pauses mouse, keyboard and clipboard control only', async () => {
    const registrar = createRegistrar(null, toolContext(), 'core');
    const run = vi.fn(async (): Promise<ToolResult> => ({ content: [{ type: 'text', text: 'ran' }] }));
    for (const cap of ['control', 'clipboardWrite'] as const) {
      const result = await inSession(() => registrar.guarded(cap, 'computer', run));
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/^PROJECT_LOCK_ACTIVE: .*mouse, keyboard and clipboard/);
    }
    expect(run).not.toHaveBeenCalled();
    expect(text(await inSession(() => registrar.guarded('read', 'read', run)))).toBe('ran');
    getConfig().ui.projectLock = false;
    expect(text(await inSession(() => registrar.guarded('control', 'computer', run)))).toBe('ran');
  });

  it('refuses files and commands for a chat without a bound project', async () => {
    await expect(inSession(() => resolveIn(getConfig().roots, '/approved/proj/app.ts', { access: 'read' }), LOOSE)).rejects.toThrow(/PROJECT_LOCK_ACTIVE: .*no bound project/);
    await expect(inSession(() => resolveCwd(toolContext(), undefined), LOOSE)).rejects.toThrow(/no bound project/);
    await expect(resolveProjectLockScope(null, null)).rejects.toThrow(/no bound project/);
  });

  it('writes only inside the project; related folders are read-only; siblings are closed', async () => {
    const roots = getConfig().roots;
    expect((await inSession(() => resolveIn(roots, '/approved/proj/new.ts', { allowMissing: true }))).real).toBe(path.join(projectReal, 'new.ts'));
    expect((await inSession(() => resolveIn(roots, 'app.ts', { access: 'read' }))).real).toBe(path.join(projectReal, 'app.ts'));
    expect((await inSession(() => resolveIn(roots, '/shared/readme.md', { access: 'read' }))).real).toBe(path.join(shared, 'readme.md'));
    await expect(inSession(() => resolveIn(roots, '/shared/readme.md'))).rejects.toThrow(/PROJECT_LOCK_ACTIVE: .*read-only/);
    await expect(inSession(() => resolveIn(roots, '/approved/proj2/secret.txt', { access: 'read' }))).rejects.toThrow(/PROJECT_LOCK_ACTIVE/);
    await expect(inSession(() => resolveIn(roots, '/approved/proj2/new.txt', { allowMissing: true }))).rejects.toThrow(/PROJECT_LOCK_ACTIVE/);
    const scope = await resolveProjectLockScope(SESSION, null);
    expect(scope.writeRootReal).toBe(projectReal);
    expect(scope.readRootsReal).toEqual([projectReal, shared]);
    // Project memory stays writable under the lock.
    const patched = await tool<{ patch: string }>('apply_patch')({ patch: addMemory('locked note') });
    expect(patched.isError, text(patched)).not.toBe(true);
  });

  it('runs commands only in the project and refuses escapes before spawning', async () => {
    expect((await inSession(() => resolveCwd(toolContext(), undefined))).real).toBe(projectReal);
    await expect(inSession(() => resolveCwd(toolContext(), '/approved/proj2'))).rejects.toThrow(/PROJECT_LOCK_ACTIVE/);
    await expect(inSession(() => resolveCwd(toolContext(), '/shared'))).rejects.toThrow(/PROJECT_LOCK_ACTIVE/);
    const exec = tool<{ cmd: string }>('exec_command');
    const blocked = await exec({ cmd: 'cd ..' });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toMatch(/^PROJECT_LOCK_BLOCKED: .*No command was run/);
    const tty = await tool<{ cmd: string; tty: boolean }>('exec_command')({ cmd: 'npm test', tty: true });
    expect(text(tty)).toMatch(/^PROJECT_LOCK_BLOCKED: an interactive terminal/);
    const stdin = tool<{ session_id: number; chars?: string }>('write_stdin');
    const typed = await stdin({ session_id: 424242, chars: 'cd ..\n' });
    expect(text(typed)).toMatch(/^PROJECT_LOCK_BLOCKED: .*No input was sent/);
    // An empty poll is not input, so it meets the ordinary process checks instead.
    expect(text(await stdin({ session_id: 424242, chars: '' }))).not.toMatch(/PROJECT_LOCK/);
    expect(text(await stdin({ session_id: 424242, chars: 'ls' }, LOOSE))).toMatch(/no bound project/);
  });

  it('keeps sibling folders with a shared prefix apart', () => {
    expect(isPathInsideDir(path.join(approved, 'proj2'), projectReal)).toBe(false);
    expect(isPathInsideDir(path.join(projectReal, 'src', 'a.ts'), projectReal)).toBe(true);
    expect(isPathInsideDir(projectReal, projectReal)).toBe(true);
  });
});

describe('project lock command check', () => {
  const locked = IS_WINDOWS ? 'C:\\work\\proj' : '/work/proj';
  const shell = IS_WINDOWS ? 'powershell' : 'bash';
  const check = (...commands: string[]) => evaluateProjectLockCommands(commands, shell, locked);

  it('allows ordinary in-project work', () => {
    for (const command of [
      'npm test', 'npx vitest run test/project-lock.test.ts', 'node scripts/write-extension-stamp.mjs', 'git status', 'git diff HEAD~1..HEAD',
      'rg -n "resolveIn" src', 'python -m pytest', 'cargo test', 'npm run test:unit', 'git push origin main', 'git push -u origin feature',
      'node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json', 'cd src; node ../scripts/x.mjs', 'cat src/../package.json'
    ]) expect(check(command), command).toEqual({ allowed: true });
    if (IS_WINDOWS) {
      expect(check('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }')).toEqual({ allowed: true });
      expect(check('Get-ChildItem -Recurse src | Select-Object -First 5')).toEqual({ allowed: true });
      expect(check('& "C:\\Program Files\\nodejs\\node.exe" scripts/a.mjs')).toEqual({ allowed: true });
      expect(check('Get-Content $env:TEMP\\log.txt')).toEqual({ allowed: true });
      expect(check('Get-Content C:\\work\\proj\\src\\a.ts')).toEqual({ allowed: true });
    }
  });

  it('refuses leaving the project folder', () => {
    for (const command of ['cd ..', 'cat ../other/secret.txt', 'npm --prefix ../other install', 'cd src; cd ../..', 'cat ~/.ssh/id_rsa']) {
      expect(check(command), command).toMatchObject({ allowed: false });
    }
    if (IS_WINDOWS) {
      for (const command of [
        'Set-Location ..', 'Push-Location ..\\proj2', 'Remove-Item -Recurse C:\\Windows\\Temp2', 'Get-Content \\\\server\\share\\x.txt',
        'Get-ChildItem $env:USERPROFILE', 'type %APPDATA%\\x.json', 'Get-Content \\Windows\\win.ini', 'cd D:', 'Remove-Item HKLM:\\Software\\X',
        'powershell -Command "Remove-Item C:\\Users -Recurse"'
      ]) expect(check(command), command).toMatchObject({ allowed: false });
    } else {
      for (const command of ['rm -rf /etc', 'cat $HOME/.bashrc', 'cd']) expect(check(command), command).toMatchObject({ allowed: false });
    }
  });

  it('refuses host-wide damage and forced pushes', () => {
    for (const command of [
      'shutdown /s /t 0', 'Restart-Computer -Force', 'Stop-Computer', 'Format-Volume -DriveLetter D', 'Clear-Disk -Number 1', 'diskpart',
      'bcdedit /set x', 'wbadmin delete catalog', 'cipher /w:C', 'reg add HKCU\\Software\\X', 'reg delete HKLM\\X', 'sc create svc', 'sc.exe stop svc',
      'schtasks /create /tn x', 'New-Service -Name x', 'git push --force', 'git push -f origin main', 'git push --force-with-lease',
      'git push origin +main', 'npm test; Restart-Computer', 'cmd /c shutdown /r'
    ]) expect(check(command), command).toMatchObject({ allowed: false });
    expect(check('npm test', 'git push --force')).toMatchObject({ allowed: false, commandIndex: 1 });
    // Searching for the word is not running it.
    expect(check('rg -n shutdown src')).toEqual({ allowed: true });
  });

  it('follows the starting folder inside the project', () => {
    const sub = IS_WINDOWS ? 'C:\\work\\proj\\src' : '/work/proj/src';
    expect(evaluateProjectLockCommands(['cd ..', 'cat ../package.json'], shell, locked, sub)).toEqual({ allowed: true });
    expect(evaluateProjectLockCommands(['cd ../..'], shell, locked, sub)).toMatchObject({ allowed: false });
    expect(evaluateProjectLockCommands(['cat ../../x'], shell, locked, sub)).toMatchObject({ allowed: false });
  });

  it('refuses interactive and encoded shells', () => {
    for (const command of ['powershell', 'pwsh -NoProfile', 'cmd', 'bash', 'powershell -enco ZQBjAGgAbwA=', 'pwsh -ec ZQBjAGgAbwA=',
      "Start-Process powershell -ArgumentList '-NoProfile','-enc','ZQBjAGgAbwA='"]) {
      expect(check(command), command).toMatchObject({ allowed: false });
    }
    for (const command of ['powershell -NoProfile -Command "npm test"', 'cmd /c npm test', 'bash scripts/build.sh', 'node -e "1"']) {
      expect(check(command), command).toEqual({ allowed: true });
    }
  });

  it.runIf(IS_WINDOWS)('sees paths behind PowerShell parameter and provider prefixes', () => {
    for (const command of ['Get-Content -Path:..\\..\\other\\x.txt', 'Get-Content -Path:~\\x.txt', 'Get-ChildItem FileSystem::\\\\srv\\share',
      'Get-ChildItem Microsoft.PowerShell.Core\\FileSystem::C:\\Users', 'Set-Content -LiteralPath:D:\\x.txt y', 'Remove-Item -Path:HKLM:\\Software\\X']) {
      expect(check(command), command).toMatchObject({ allowed: false });
    }
    expect(check('Get-Content -Path:src\\a.ts')).toEqual({ allowed: true });
    // Tool install folders are allowed only as the program, never as a target.
    expect(check('& "C:\\Program Files\\nodejs\\node.exe" -v')).toEqual({ allowed: true });
    expect(check('Copy-Item x.dll "C:\\Program Files\\nodejs\\x.dll"')).toMatchObject({ allowed: false });
  });
});

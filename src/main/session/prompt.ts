import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileStream } from '../codex/filesystem.js';
import { durableRevision, readDurable, writeDurableSoon } from '../durable.js';
import { effectiveCapabilities, getConfig, MAX_MCP_INSTRUCTIONS_CHARS } from '../config.js';
import { currentCoreInstructions } from '../mcp/instructions.js';
import { getSessionProject, localProjectPath, projectWorkspace, relatedFolderContext, serverRootOf } from '../projects.js';
import { getSession } from './store.js';
import { fsForRoot } from '../remote/project-fs.js';
import { resolvePath } from '../sandbox.js';
import { MAX_CHATGPT_MESSAGE_CHARS, prependUserPrompt } from '../../shared/user-prompt.js';
import { selectedSkillInstructions, type SelectedSkill } from './skill-prompt.js';
import { listSkillLibrary, skillLibraryInstructions } from '../skill-library.js';
import type { RoutedSkillSelection } from '../../shared/skill-routing.js';
import { projectSkillPackAdvice } from '../../shared/project-skill-packs.js';
import { invokedSkills } from '../../shared/skill-invocation.js';
import { geminiWorkerCoreInstructions } from './gemini-worker-instructions.js';
import {
  chatgptDualBrainVerifyDirective,
  geminiPrimeExecutionDirective,
  geminiPrimeCoreInstructions
} from './gemini-prime-instructions.js';
import { formatProjectMemoryPrompt, PROJECT_MEMORY_VIRTUAL_PATH, readProjectMemory } from '../project-memory.js';
import { getProviderContextAdapter, sharedProjectEvidenceEnabled, unifiedContextEngineEnabled } from '../context-engine.js';
import { pluginManager } from '../plugins/manager.js';
import { normalizeChatProvider, type ChatProvider } from '../../shared/chat-provider.js';
import type { GeminiChatMode } from '../../shared/session.js';

export const PROJECT_LOCK_PROMPT_NOTE =
  '# Project Lock ON: edits & shell commands confined to this project folder; desktop control paused';

/** Cap inlined AGENTS.md on top-level Gemini Prime openings; Prime can read the rest via `core.read`. */
export const GEMINI_INLINE_AGENTS_MAX_CHARS = 3_000;

function trimGeminiInlineAgents(agents: ProjectInstructions): ProjectInstructions {
  const normalized = agents.text.replace(/\r\n?/g, '\n');
  if (normalized.length <= GEMINI_INLINE_AGENTS_MAX_CHARS) return agents;
  let cut = GEMINI_INLINE_AGENTS_MAX_CHARS;
  const lastNewline = normalized.lastIndexOf('\n', cut);
  if (lastNewline >= cut - 400) cut = lastNewline;
  if (cut > 0 && /[\uD800-\uDBFF]/.test(normalized[cut - 1]!)) cut--;
  return { ...agents, text: normalized.slice(0, cut), truncated: true };
}

type PromptScope = { id?: string; sessionId?: string | null; conversationId?: string | null; projectId?: string | null; autoSkills?: readonly RoutedSkillSelection[];
  /** Verified broker-owned worker checkout; the selected project is only the source of instructions. */
  workingDirectory?: string;
  /** A sub-agent's opening: it reads its source project's instructions, never the project's related folders. */
  subAgent?: boolean;
  /** Only for provider-verified Gemini workers. Never change ChatGPT prime/worker prompts. */
  geminiWorker?: boolean;
  /** Existing helper's source session; helpers are never top-level Gemini Prime sessions. */
  decisionSourceSessionId?: string;
  /** The provider chosen at admission. A top-level Gemini opening gets the compact Gemini Prime protocol. */
  provider?: ChatProvider;
  /** Top-level Gemini composer pill (`chat` | `task`). Clamped to `chat` for workers; `task` omits local MCP setup. */
  geminiChatMode?: GeminiChatMode;
  /** Automated InputEntry fields: automated follow-ups never re-inject the Dual-Brain directive. */
  recovery?: unknown;
  afterStop?: boolean;
  scheduled?: unknown;
  finishOwner?: unknown;
  purpose?: 'user' | 'decision' | 'rotation';
  continuedFrom?: 'recovery';
  authoredSource?: 'text' | 'objective' | 'none';
};
export type PromptLimits = { maxChars: number; maxBytes: number };
type ProjectInstructions = { directory: string; text: string; truncated: boolean;
  /** Related folders (#1689): available ones only, by their approved names. Context, not a working directory. */
  related?: string[];
  /** A next-turn project note (#1919): an empty list is said, so a folder named earlier no longer applies. */
  relatedNote?: boolean };
const limits: PromptLimits = { maxChars: MAX_CHATGPT_MESSAGE_CHARS, maxBytes: Infinity };
const cutNotice = '\n\n[Cut off because of the message limit. Read AGENTS.md yourself for the remaining instructions.]';

const promptFolder = (scope: PromptScope) => scope.sessionId ? getSessionProject(scope.sessionId)
  : scope.projectId ? projectWorkspace(scope.projectId) : Promise.resolve(null);
/** The related folders of this chat's project (#1689), read when the message is prepared, so never stale. */
const scopeProject = async (scope: PromptScope): Promise<string | null> =>
  (scope.sessionId ? (await getSession(scope.sessionId))?.projectId : scope.projectId) ?? null;
const relatedFolders = async (scope: PromptScope): Promise<string[]> => {
  const project = await scopeProject(scope);
  const related = await relatedFolderContext(project);
  // The chat moved to another project while its folders were read: they are not this message's (CodeRabbit on #2053).
  if (await scopeProject(scope) !== project) throw new Error('The selected project changed during Skill preparation');
  return related;
};
/** The line after the project directory; it says plainly that nothing about the working directory changes. */
export function relatedFoldersLine(related: readonly string[]): string {
  return related.length ? `\nRelated folders (other approved folders this work also uses): ${related.join(', ')}. Your working directory stays the project directory; read a related folder's own AGENTS.md before you change files there.` : '';
}

/** One selected folder, never cwd inference, global discovery or a recursive document scan. */
async function projectInstructions(scope: PromptScope): Promise<ProjectInstructions | null> {
  if (!scope.sessionId && !scope.projectId) return null;
  // Existing sessions own their project; a caller-provided project cannot replace that binding.
  const folder = scope.sessionId ? await getSessionProject(scope.sessionId)
    : await projectWorkspace(scope.projectId!);
  if (!folder) return null;
  const directoryOnly = { directory: folder.virtual, text: '', truncated: false };
  if (!effectiveCapabilities(getConfig()).read) return directoryOnly;
  // A folder on a server (#1469) keeps its AGENTS.md there: it is resolved by its virtual path,
  // inside the same containment checks, and read over that server's SFTP session.
  const server = serverRootOf(folder.virtual);
  const filename = server ? `${folder.virtual.replace(/\/+$/, '')}/AGENTS.md` : path.join(folder.real, 'AGENTS.md');
  const where = server ? { remote: true } : {};
  try {
    const resolved = await resolvePath(getConfig().roots, filename, { allowMissing: true, ...where });
    // At most four UTF-8 bytes per available UTF-16 code unit, plus one byte to detect overflow.
    // Stream a bounded prefix so even a gigabyte AGENTS.md never becomes a gigabyte allocation.
    const budget = MAX_CHATGPT_MESSAGE_CHARS * 4;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of server ? fsForRoot(server).readFileStream(resolved.real) : readFileStream(resolved.real)) {
      const kept = chunk.subarray(0, Math.max(0, budget + 1 - bytes));
      chunks.push(kept);
      bytes += kept.length;
      if (bytes > budget) break;
    }
    const data = Buffer.concat(chunks);
    // Streaming decode leaves an incomplete final codepoint out of a shortened prefix.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, budget), { stream: bytes > budget });
    if (text.includes('\0')) throw new Error('AGENTS.md must be a UTF-8 text file');
    // Permission/path changes during the asynchronous read cannot publish another folder's text.
    const current = scope.sessionId ? await getSessionProject(scope.sessionId) : await projectWorkspace(scope.projectId!);
    const checked = await resolvePath(getConfig().roots, filename, where);
    if (!current || current.real !== folder.real || checked.real !== resolved.real || !effectiveCapabilities(getConfig()).read)
      throw new Error('Project instructions changed location or permission while being read');
    return { directory: current.virtual, text: text.trim() ? text : '', truncated: bytes > budget };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const current = scope.sessionId ? await getSessionProject(scope.sessionId) : await projectWorkspace(scope.projectId!);
      if (current?.real === folder.real) return { ...directoryOnly, directory: current.virtual };
    }
    // Do not expose native filesystem paths through the browser bridge's error response.
    throw new Error('Could not read the selected folder\'s AGENTS.md safely');
  }
}

/** Preserve Core/task; reduce AGENTS to 5k before sharing remaining space across Skills. */
export function fitSessionPrompt(
  text: string,
  core: string,
  agents: ProjectInstructions | null = null,
  budget = limits,
  skills: SelectedSkill[] = [],
  workingDirectory?: string,
  projectMemory = ''
): string {
  const fits = (value: string): boolean => value.length <= Math.min(MAX_CHATGPT_MESSAGE_CHARS, budget.maxChars) &&
    Buffer.byteLength(value, 'utf8') <= budget.maxBytes;
  const projectHeader = workingDirectory
    ? `Worker working directory (allocated Git worktree): ${workingDirectory}\nUse this directory as your default working directory and keep worker task changes in this allocated worktree. The source project's AGENTS.md supplies instructions only; never use the source project as your working directory. This worktree grants no additional filesystem permissions.`
    : agents ? `Selected project directory: ${agents.directory}\nUse this directory as your default working directory and keep task work there unless the user or task requires another approved location. This project association grants no additional filesystem permissions.${agents.relatedNote && !agents.related?.length
      ? '\nRelated folders: none. A related folder named earlier in this chat no longer applies.' : relatedFoldersLine(agents.related ?? [])}` : '';
  const mandatory = [core, projectHeader].filter(Boolean).join('\n\n');
  const base = prependUserPrompt(text, mandatory);
  if (!fits(base)) throw new Error('The message and main instructions exceed the delivery limit (maximum 96,000 characters). Shorten the message or standing instructions.');
  const content = agents?.text.replace(/\r\n?/g, '\n') ?? '';
  const memory = projectMemory.replace(/\r\n?/g, '\n').trim();
  const prefix = (value: string, length: number): string => {
    if (length > 0 && length < value.length && /[\uD800-\uDBFF]/.test(value[length - 1]!)) length--;
    return value.slice(0, length);
  };
  const memOpenTag = '<project-memory>\n';
  const memCloseTag = '\n</project-memory>';
  const memOpenAt = memory.indexOf(memOpenTag);
  const memCloseAt = memOpenAt >= 0 ? memory.indexOf(memCloseTag, memOpenAt + memOpenTag.length) : -1;
  const memParts = memOpenAt >= 0 && memCloseAt >= 0
    ? {
        head: memory.slice(0, memOpenAt + memOpenTag.length),
        body: memory
          .slice(memOpenAt + memOpenTag.length, memCloseAt)
          .replace(/\n… \(truncated; read [^\n]+\)$/, ''),
        tail: memory.slice(memCloseAt),
        truncNotice: `\n… (truncated; read ${PROJECT_MEMORY_VIRTUAL_PATH} for the rest)`
      }
    : null;
  const memoryMaxBody = memParts ? memParts.body.length : (memory ? 1 : 0);
  const renderMemory = (bodyCap: number): string => {
    if (!memory || bodyCap <= 0) return '';
    if (!memParts) return memory;
    if (bodyCap >= memParts.body.length && memory.indexOf(memParts.truncNotice) < 0) return memory;
    const clipped = prefix(memParts.body, bodyCap);
    if (!clipped) return '';
    const needsNotice = clipped.length < memParts.body.length || memory.indexOf(memParts.truncNotice) >= 0;
    return `${memParts.head}${clipped}${needsNotice ? memParts.truncNotice : ''}${memParts.tail}`;
  };
  const render = (length: number, skillCap = Infinity, memoryCap = memoryMaxBody): string => {
    const sections = skills.map(skill => {
      const body = prefix(skill.text, skillCap);
      const filename = skill.path ?? `/skills/${skill.id}/SKILL.md`;
      const notice = body.length < skill.text.length
        ? `\n\n[Shortened to fit the message. Read ${filename} for the remaining instructions.]` : '';
      return `# Selected skill: /${skill.id}\nPath: ${filename}\n\n<SKILL_INSTRUCTIONS>\n${body}${notice}\n</SKILL_INSTRUCTIONS>`;
    });
    if (agents && content) sections.push(`${projectHeader}\n\n${workingDirectory ? '# Source project AGENTS.md instructions (reference only; not a working directory)' : `# AGENTS.md instructions for ${agents.directory}`}\n\n<INSTRUCTIONS>\n${prefix(content, length)}${length < content.length || agents.truncated ? cutNotice : ''}\n</INSTRUCTIONS>`);
    else if (projectHeader) sections.push(projectHeader);
    const memBlock = renderMemory(memoryCap);
    if (memBlock) sections.push(memBlock);
    return prependUserPrompt(text, [core, ...sections].filter(Boolean).join('\n\n'));
  };
  const full = render(content.length);
  if (fits(full)) return full;
  const largestFit = (low: number, high: number, candidate: (n: number) => string): string => {
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(candidate(middle))) low = middle;
      else high = middle - 1;
    }
    return candidate(low);
  };
  // Without Skills, retain the existing AGENTS-only fitting behavior (prioritizing concise project memory).
  if (!skills.length) {
    if (fits(render(0))) return largestFit(0, content.length, n => render(n));
    if (memory && fits(render(0, Infinity, 0))) return largestFit(0, memoryMaxBody, m => render(0, Infinity, m));
    return base;
  }
  // Include the whole code point crossing the floor rather than dropping below it.
  let floor = Math.min(5_000, content.length);
  if (floor < content.length && /[\uD800-\uDBFF]/.test(content[floor - 1] ?? '')) floor++;
  if (fits(render(floor))) return largestFit(floor, content.length, n => render(n));
  // A common prefix cap shares space across all selected files; later skills never vanish.
  if (fits(render(floor, 0))) {
    return largestFit(0, Math.max(...skills.map(skill => skill.text.length)), n => render(floor, n));
  }
  if (memory && fits(render(floor, 0, 0))) {
    return largestFit(0, memoryMaxBody, m => render(floor, 0, m));
  }
  throw new Error('The message, main instructions, 5,000-character AGENTS minimum and selected skill references exceed the delivery limit. Shorten the message or standing instructions.');
}

/** Plugin tools the Plugins surface exposes right now; an unavailable manager exposes none. */
function activePluginToolsCount(): number {
  try { return pluginManager.tools().length; } catch { return 0; }
}

async function isTopLevelGeminiPrime(scope: PromptScope): Promise<boolean> {
  if (scope.geminiWorker || scope.subAgent || scope.decisionSourceSessionId) return false;
  if (normalizeChatProvider(scope.provider) !== 'gemini') return false;
  if (!scope.sessionId) return true;
  const kind = (await getSession(scope.sessionId))?.origin?.kind;
  return kind !== 'worker' && kind !== 'helper';
}

async function isTopLevelChatGptPrime(scope: PromptScope): Promise<boolean> {
  if (scope.geminiWorker || scope.subAgent || scope.decisionSourceSessionId) return false;
  if (scope.provider !== undefined && normalizeChatProvider(scope.provider) !== 'chatgpt') return false;
  if (!scope.sessionId) return true;
  const session = await getSession(scope.sessionId);
  if (!session) return true;
  return session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' &&
    normalizeChatProvider(session.provider) === 'chatgpt';
}

function isHumanFollowup(scope: PromptScope): boolean {
  return !scope.recovery &&
    !scope.afterStop &&
    !scope.scheduled &&
    !scope.finishOwner &&
    scope.purpose !== 'rotation' &&
    scope.purpose !== 'decision' &&
    scope.continuedFrom !== 'recovery' &&
    scope.authoredSource !== 'none';
}

/** Opening normal/worker messages only. Callers own first-message eligibility;
 * follow-ups, helpers, handoff requests and resumed bootstraps never call this. */
export async function prepareSessionPrompt(text: string, scope: PromptScope = {}, budget = limits, authored = text): Promise<string> {
  if (scope.geminiWorker && !scope.subAgent) throw new Error('Gemini worker prompt requires a sub-agent assignment');
  const geminiPrime = await isTopLevelGeminiPrime(scope);
  if (geminiPrime && scope.geminiChatMode === 'task') {
    if (scope.id) pendingFollowupDirectiveByInputId.delete(scope.id);
    const normalized = text.replace(/\r\n?/g, '\n');
    if (normalized.length > Math.min(MAX_CHATGPT_MESSAGE_CHARS, budget.maxChars) ||
        Buffer.byteLength(normalized, 'utf8') > budget.maxBytes) {
      throw new Error('The message and main instructions exceed the delivery limit (maximum 96,000 characters). Shorten the message or standing instructions.');
    }
    return normalized;
  }
  const folder = await promptFolder(scope);
  const skillScope = { projectPath: localProjectPath(folder) };
  // Automatic routing has already frozen its decision from the app's published Skill catalog at
  // admission, so those Skills come from that catalog: only the selected body is read below. Every
  // other Skill the chat can use is still listed, exactly as without routing.
  const library = await listSkillLibrary(scope.autoSkills !== undefined ? { ...skillScope, managedFromCatalog: true } : skillScope);
  const config = getConfig();
  const caps = effectiveCapabilities(config);
  const standing = String(config.mcp?.instructions || '').slice(0, MAX_MCP_INSTRUCTIONS_CHARS);
  const sessionOriginKind = scope.sessionId ? (await getSession(scope.sessionId))?.origin?.kind : undefined;
  const isHelper = Boolean(scope.decisionSourceSessionId) || sessionOriginKind === 'helper';
  // Gemini Web has no native connector: a top-level Gemini chat requests tools through the
  // marked cos-mcp fence, so it gets the compact Prime protocol naming only enabled surfaces.
  const baseCore = scope.geminiWorker
    ? geminiWorkerCoreInstructions(standing)
    : geminiPrime
      ? geminiPrimeCoreInstructions({
        capabilities: caps,
        multiAgentEnabled: config.multiAgent.enabled === true,
        activePluginToolsCount: activePluginToolsCount(),
        standingInstructions: standing,
        projectLock: config.ui.projectLock === true && !isHelper,
        dualBrainVerify: config.ui.dualBrainVerify === true,
        workerFirst: config.ui.geminiWorkerFirst === true,
        contextMode: config.ui.geminiContextMode === true && config.sessions.record,
        codeMode: config.ui.geminiCodeMode === true,
        projectEvidence: sharedProjectEvidenceEnabled(config),
        defaultReviewerModel: config.multiAgent.defaultModel,
        defaultReviewerEffort: config.multiAgent.defaultReasoning
      })
      : await currentCoreInstructions(library);
  // The compact Prime protocol does not use currentCoreInstructions(). Restore its
  // opt-in metadata catalog here rather than duplicating discovery or injecting
  // every SKILL.md. Worker-first alone does not opt into the global catalog.
  const primeSkills = geminiPrime && caps.read && library.includeInstructions && library.skills.length &&
      config.ui.autoSelectSkills === true
    ? skillLibraryInstructions({ ...library, maxContextTokens: Math.min(library.maxContextTokens ?? 500, 500) })
    : '';
  const packAdvice = geminiPrime && !!skillScope.projectPath && caps.read && library.includeInstructions &&
      config.ui.autoSelectSkills === true &&
      scope.authoredSource !== 'none' && !scope.autoSkills?.length && !invokedSkills(authored).length
    ? projectSkillPackAdvice(authored, library.skills) : '';
  const chatgptPrime = !geminiPrime && await isTopLevelChatGptPrime(scope);
  const chatgptDualBrain = chatgptPrime
    ? chatgptDualBrainVerifyDirective({
      capabilities: caps,
      multiAgentEnabled: config.multiAgent.enabled === true,
      dualBrainVerify: config.ui.dualBrainVerify === true
    })
    : '';
  const core = [baseCore, primeSkills, packAdvice, chatgptDualBrain,
    config.ui.projectLock === true && !isHelper ? PROJECT_LOCK_PROMPT_NOTE : ''].filter(Boolean).join('\n\n');
  const skills = await selectedSkillInstructions(authored, skillScope, library, scope.autoSkills);
  fitSessionPrompt(text, core, null, budget, [], scope.workingDirectory); // Only Core/task overflow is mandatory.
  const projectId = await scopeProject(scope);
  const memoryShadowed = config.roots.some(root => root.name.toLowerCase() === 'memory');
  const isWorkerScope = Boolean(scope.subAgent || scope.workingDirectory);
  const unifiedOn = unifiedContextEngineEnabled(config);
  const adapter = getProviderContextAdapter(scope.provider ?? (geminiPrime ? 'gemini' : 'chatgpt'), isWorkerScope ? 'worker' : 'prime');
  const mem = projectId && caps.read && !memoryShadowed ? await readProjectMemory(projectId).catch(() => null) : null;
  const memContent = mem && unifiedOn && isWorkerScope && mem.content.length > adapter.projectMemoryPromptMaxChars
    ? mem.content.slice(0, adapter.projectMemoryPromptMaxChars)
    : (mem?.content ?? '');
  const projectMemory = mem && (mem.updatedAt !== null || caps.create || caps.edit)
    ? formatProjectMemoryPrompt(memContent, mem.updatedAt !== null)
    : '';
  const found = await projectInstructions(scope);
  // A worker, in its own worktree or not, keeps only its directory line: its source project's related
  // folders are the person's context for the project's chats, not a worker's (CodeRabbit on #2053).
  const rawAgents = found && !scope.workingDirectory && !scope.subAgent ? { ...found, related: await relatedFolders(scope) } : found;
  const shouldTrimAgents = Boolean(
    rawAgents &&
    ((geminiPrime && rawAgents.text.length > GEMINI_INLINE_AGENTS_MAX_CHARS) ||
     (unifiedOn && isWorkerScope && rawAgents.text.length > adapter.inlineAgentsMaxChars))
  );
  const agents = shouldTrimAgents && rawAgents
    ? trimGeminiInlineAgents(rawAgents)
    : rawAgents;
  if ((await promptFolder(scope))?.real !== folder?.real || (await scopeProject(scope)) !== projectId) {
    throw new Error('The selected project changed during Skill preparation');
  }
  const fitted = fitSessionPrompt(text, core, agents, budget, skills, scope.workingDirectory, projectMemory);
  if (scope.id) {
    await ensureFollowupDirectiveHydrated();
    const normalizedFitted = fitted.replace(/\r\n?/g, '\n');
    const normalizedCore = core ? core.replace(/\r\n?/g, '\n') : '';
    if (!isHelper && !scope.geminiWorker && !scope.subAgent && normalizedCore && normalizedFitted.includes(normalizedCore)) {
      const followupParts: string[] = [];
      const openingRequiredParts: string[] = [];
      if (geminiPrime) {
        const execOpts = {
          capabilities: caps,
          multiAgentEnabled: config.multiAgent.enabled === true,
          dualBrainVerify: config.ui.dualBrainVerify === true,
          workerFirst: config.ui.geminiWorkerFirst === true,
          defaultReviewerModel: config.multiAgent.defaultModel,
          defaultReviewerEffort: config.multiAgent.defaultReasoning
        };
        const executionFollowup = geminiPrimeExecutionDirective(execOpts, true);
        if (executionFollowup) followupParts.push(executionFollowup);
        const executionOpening = geminiPrimeExecutionDirective(execOpts, false);
        if (executionOpening) openingRequiredParts.push(executionOpening);
      } else if (chatgptDualBrain) {
        followupParts.push(chatgptDualBrain);
        openingRequiredParts.push(chatgptDualBrain);
      }
      if (config.ui.projectLock === true) {
        followupParts.push(PROJECT_LOCK_PROMPT_NOTE);
        openingRequiredParts.push(PROJECT_LOCK_PROMPT_NOTE);
      }
      const requiredStrings = openingRequiredParts.map(part => part.replace(/\r\n?/g, '\n'));
      if (followupParts.length > 0 && requiredStrings.length > 0 && requiredStrings.every(part => normalizedFitted.includes(part))) {
        setBoundedMapEntry(
          pendingFollowupDirectiveByInputId,
          scope.id,
          {
            sessionId: scope.sessionId ?? null,
            conversationId: scope.conversationId ?? null,
            hash: createHash('sha256').update(followupParts.join('\n\n'), 'utf8').digest('hex'),
            requiredStrings
          },
          FOLLOWUP_DIRECTIVE_CACHE_MAX
        );
      } else {
        pendingFollowupDirectiveByInputId.delete(scope.id);
      }
    } else {
      pendingFollowupDirectiveByInputId.delete(scope.id);
    }
  }
  return fitted;
}

const FOLLOWUP_DIRECTIVE_CACHE_MAX = 256;
export const FOLLOWUP_DIRECTIVE_STATE = 'followup-directives';
const FOLLOWUP_DIRECTIVE_ROOT_SENTINEL = 'followup-directives-root';
const FOLLOWUP_DIRECTIVE_VERSION = 1;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const lastDeliveredFollowupDirectiveBySessionConv = new Map<string, string>();
let followupDirectiveRootRevision: number | null = null;
let followupDirectiveCacheGeneration = 0;
let followupDirectiveHydrated = false;
let followupDirectiveHydrateFlight: Promise<void> | null = null;
const pendingFollowupDirectiveByInputId = new Map<string, {
  sessionId: string | null;
  conversationId: string | null;
  hash: string;
  requiredStrings: string[];
}>();

function followupDirectiveKey(sessionId: string, conversationId: string): string {
  return `${sessionId}:${conversationId}`;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function syncFollowupDirectiveStoreGeneration(): void {
  const currentRootRev = durableRevision(FOLLOWUP_DIRECTIVE_ROOT_SENTINEL);
  if (followupDirectiveRootRevision !== null && followupDirectiveRootRevision !== currentRootRev) {
    lastDeliveredFollowupDirectiveBySessionConv.clear();
    pendingFollowupDirectiveByInputId.clear();
    followupDirectiveHydrated = false;
    followupDirectiveHydrateFlight = null;
    followupDirectiveCacheGeneration++;
  }
  followupDirectiveRootRevision = currentRootRev;
}

function snapshotFollowupDirectives(): { version: 1; entries: Record<string, string> } {
  const entries: Record<string, string> = {};
  for (const [key, hash] of lastDeliveredFollowupDirectiveBySessionConv.entries()) {
    if (SHA256_HEX_RE.test(hash)) entries[key] = hash;
  }
  return { version: FOLLOWUP_DIRECTIVE_VERSION, entries };
}

function persistFollowupDirectivesSoon(): void {
  try {
    writeDurableSoon(FOLLOWUP_DIRECTIVE_STATE, snapshotFollowupDirectives());
  } catch {
    // Fail safely to in-memory cache when durable storage is unavailable.
  }
}

async function ensureFollowupDirectiveHydrated(): Promise<void> {
  syncFollowupDirectiveStoreGeneration();
  if (followupDirectiveHydrated) return;
  if (followupDirectiveHydrateFlight) return followupDirectiveHydrateFlight;
  const generationAtStart = followupDirectiveRootRevision;
  const cacheGenerationAtStart = followupDirectiveCacheGeneration;
  followupDirectiveHydrateFlight = (async () => {
    try {
      const raw = await readDurable<unknown>(FOLLOWUP_DIRECTIVE_STATE);
      if (
        followupDirectiveRootRevision !== generationAtStart ||
        followupDirectiveCacheGeneration !== cacheGenerationAtStart ||
        durableRevision(FOLLOWUP_DIRECTIVE_ROOT_SENTINEL) !== generationAtStart
      ) return;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const doc = raw as { version?: unknown; entries?: unknown };
        if (
          doc.version === FOLLOWUP_DIRECTIVE_VERSION &&
          doc.entries &&
          typeof doc.entries === 'object' &&
          !Array.isArray(doc.entries)
        ) {
          const diskEntries: Array<[string, string]> = [];
          for (const [key, value] of Object.entries(doc.entries as Record<string, unknown>)) {
            if (key.length > 0 && key.length <= 256 && typeof value === 'string' && SHA256_HEX_RE.test(value)) {
              diskEntries.push([key, value]);
            }
          }
          // Merge disk entries underneath any newer in-memory commits made before hydration completed.
          const liveEntries = [...lastDeliveredFollowupDirectiveBySessionConv.entries()];
          lastDeliveredFollowupDirectiveBySessionConv.clear();
          for (const [key, value] of diskEntries.slice(-FOLLOWUP_DIRECTIVE_CACHE_MAX)) {
            setBoundedMapEntry(lastDeliveredFollowupDirectiveBySessionConv, key, value, FOLLOWUP_DIRECTIVE_CACHE_MAX);
          }
          for (const [key, value] of liveEntries) {
            setBoundedMapEntry(lastDeliveredFollowupDirectiveBySessionConv, key, value, FOLLOWUP_DIRECTIVE_CACHE_MAX);
          }
        }
      }
      followupDirectiveHydrated = true;
    } catch {
      // Fail safely to in-memory cache when durable storage is uninitialized or unreadable.
      followupDirectiveHydrated = true;
    } finally {
      followupDirectiveHydrateFlight = null;
    }
  })();
  return followupDirectiveHydrateFlight;
}

/** Promote a prepared opening or follow-up directive hash only after native Send is confirmed (`sent`). */
export function commitDeliveredFollowupDirective(
  inputId: string,
  sessionId: string | null | undefined,
  conversationId: string | null | undefined,
  deliveryText?: string | null
): boolean {
  syncFollowupDirectiveStoreGeneration();
  const pending = pendingFollowupDirectiveByInputId.get(inputId);
  if (!pending) return false;
  pendingFollowupDirectiveByInputId.delete(inputId);
  if (!sessionId || !conversationId ||
      (pending.sessionId !== null && pending.sessionId !== sessionId) ||
      (pending.conversationId !== null && pending.conversationId !== conversationId)) {
    return false;
  }
  if (typeof deliveryText !== 'string') return false;
  const normalizedDelivery = deliveryText.replace(/\r\n?/g, '\n');
  if (!pending.requiredStrings.every(part => normalizedDelivery.includes(part))) {
    return false;
  }
  setBoundedMapEntry(
    lastDeliveredFollowupDirectiveBySessionConv,
    followupDirectiveKey(sessionId, conversationId),
    pending.hash,
    FOLLOWUP_DIRECTIVE_CACHE_MAX
  );
  if (followupDirectiveHydrated) {
    persistFollowupDirectivesSoon();
  } else {
    const commitGen = followupDirectiveRootRevision;
    const commitCacheGen = followupDirectiveCacheGeneration;
    void ensureFollowupDirectiveHydrated()
      .then(() => {
        if (
          followupDirectiveRootRevision === commitGen &&
          followupDirectiveCacheGeneration === commitCacheGen &&
          durableRevision(FOLLOWUP_DIRECTIVE_ROOT_SENTINEL) === commitGen
        ) {
          persistFollowupDirectivesSoon();
        }
      })
      .catch(() => undefined);
  }
  return true;
}

export function resetFollowupDirectiveCacheForTest(options?: { clearDurable?: boolean }): void {
  lastDeliveredFollowupDirectiveBySessionConv.clear();
  pendingFollowupDirectiveByInputId.clear();
  followupDirectiveHydrated = false;
  followupDirectiveHydrateFlight = null;
  followupDirectiveRootRevision = null;
  followupDirectiveCacheGeneration++;
  if (options?.clearDurable) {
    try { writeDurableSoon(FOLLOWUP_DIRECTIVE_STATE, null); } catch { /* ignore */ }
  }
}

/**
 * Explicit follow-up selection adds Skills only, never repeats opening setup. `projectNote` (#1919):
 * the chat was moved into a project since its last message from the person, so this one carries the
 * project's folder line once, the same line a new chat there starts with.
 */
export async function prepareSkillFollowup(text: string, authored: string, budget = limits, scope: PromptScope = {}, projectNote = false): Promise<string> {
  const geminiPrime = await isTopLevelGeminiPrime(scope);
  if (geminiPrime && scope.geminiChatMode === 'task') {
    if (scope.id) pendingFollowupDirectiveByInputId.delete(scope.id);
    return text.replace(/\r\n?/g, '\n');
  }
  const folder = await promptFolder(scope);
  const skills = await selectedSkillInstructions(authored, { projectPath: localProjectPath(folder) }, undefined, scope.autoSkills);
  const note = projectNote && folder ? { directory: folder.virtual, text: '', truncated: false, related: await relatedFolders(scope), relatedNote: true } : null;
  if ((await promptFolder(scope))?.real !== folder?.real) throw new Error('The selected project changed during Skill preparation');
  const config = getConfig();
  const human = isHumanFollowup(scope);
  const isHelper = Boolean(scope.decisionSourceSessionId) ||
    (scope.sessionId ? (await getSession(scope.sessionId))?.origin?.kind === 'helper' : false);
  const chatgptPrime = !geminiPrime && await isTopLevelChatGptPrime(scope);
  const coreParts: string[] = [];
  if (geminiPrime && human) {
    const execution = geminiPrimeExecutionDirective({
      capabilities: effectiveCapabilities(config),
      multiAgentEnabled: config.multiAgent.enabled === true,
      dualBrainVerify: config.ui.dualBrainVerify === true,
      workerFirst: config.ui.geminiWorkerFirst === true,
      defaultReviewerModel: config.multiAgent.defaultModel,
      defaultReviewerEffort: config.multiAgent.defaultReasoning
    }, true);
    if (execution) coreParts.push(execution);
  } else if (chatgptPrime && human) {
    const dual = chatgptDualBrainVerifyDirective({
      capabilities: effectiveCapabilities(config),
      multiAgentEnabled: config.multiAgent.enabled === true,
      dualBrainVerify: config.ui.dualBrainVerify === true
    });
    if (dual) coreParts.push(dual);
  }
  if (config.ui.projectLock === true && human && !isHelper) {
    coreParts.push(PROJECT_LOCK_PROMPT_NOTE);
  }
  let core = coreParts.join('\n\n');
  let pendingStage: { inputId: string; sessionId: string; conversationId: string; hash: string; requiredStrings: string[] } | null = null;
  if ((geminiPrime || chatgptPrime || config.ui.projectLock === true) && human && !isHelper && scope.sessionId && scope.conversationId && coreParts.length > 0) {
    await ensureFollowupDirectiveHydrated();
    const directiveKey = followupDirectiveKey(scope.sessionId, scope.conversationId);
    const directiveHash = createHash('sha256').update(core, 'utf8').digest('hex');
    if (lastDeliveredFollowupDirectiveBySessionConv.get(directiveKey) === directiveHash) {
      setBoundedMapEntry(lastDeliveredFollowupDirectiveBySessionConv, directiveKey, directiveHash, FOLLOWUP_DIRECTIVE_CACHE_MAX);
      if (scope.id) pendingFollowupDirectiveByInputId.delete(scope.id);
      core = '';
    } else if (scope.id) {
      pendingStage = {
        inputId: scope.id,
        sessionId: scope.sessionId,
        conversationId: scope.conversationId,
        hash: directiveHash,
        requiredStrings: coreParts.map(part => part.replace(/\r\n?/g, '\n'))
      };
    }
  } else if (scope.id) {
    pendingFollowupDirectiveByInputId.delete(scope.id);
  }
  // Keep directive cache untouched if fitSessionPrompt throws or before delivery is confirmed (`sent`).
  const fitted = core || skills.length || note ? fitSessionPrompt(text, core, note, budget, skills) : text;
  const normalizedFitted = pendingStage ? fitted.replace(/\r\n?/g, '\n') : '';
  if (pendingStage && pendingStage.requiredStrings.every(part => normalizedFitted.includes(part))) {
    setBoundedMapEntry(
      pendingFollowupDirectiveByInputId,
      pendingStage.inputId,
      {
        sessionId: pendingStage.sessionId,
        conversationId: pendingStage.conversationId,
        hash: pendingStage.hash,
        requiredStrings: pendingStage.requiredStrings
      },
      FOLLOWUP_DIRECTIVE_CACHE_MAX
    );
  }
  return fitted;
}

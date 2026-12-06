/** Advisory-only topic routing. The existing catalog/importer owns installation,
 * and explicit slash selections still own invocation. No filesystem or network. */
import type { LibrarySkill } from './skills.js';

export interface ProjectSkillPack {
  id: string;
  label: string;
  skillIds: readonly string[];
  /** Fixed app-authored explanation, never text copied from an external skill. */
  reason: string;
}

const PACKS: readonly { pack: ProjectSkillPack; match: RegExp }[] = [
  { pack: { id: 'web-app', label: 'Website / web app', reason: 'Interface, accessibility, validation and security',
    skillIds: ['web-app-development', 'accessibility-review', 'test-first-bugfix', 'security-review', 'code-review'] },
    match: /\b(?:website|web\s*app|web\s*site|frontend|front-end|react|next[.]js|vue|svelte|trang web|ung dung web|landing page|dashboard)\b/ },
  { pack: { id: 'software', label: 'Software / app', reason: 'Architecture, implementation, tests and independent review',
    skillIds: ['plan-a-project', 'explore-codebase', 'test-first-bugfix', 'security-review', 'code-review'] },
    match: /\b(?:desktop app|mobile app|software|application|api|backend|electron|ung dung|phan mem|lap trinh|xay dung app|tao app)\b/ },
  { pack: { id: 'data', label: 'Data / analysis', reason: 'Reproducible data analysis and source checks',
    skillIds: ['data-analysis', 'sql-queries', 'research-with-sources', 'clear-writing'] },
    match: /\b(?:dataset|spreadsheet|csv|sql|data analysis|du lieu|phan tich du lieu|bang tinh)\b/ },
  { pack: { id: 'research', label: 'Research / documentation', reason: 'Evidence, synthesis and clear documentation',
    skillIds: ['research-with-sources', 'summarize-documents', 'write-documentation', 'clear-writing'] },
    match: /\b(?:research|documentation|research report|nghien cuu|tai lieu|bao cao)\b/ }
];

/** Shared with tests and the library's reviewed, user-installable suggestions. */
export const PROJECT_SKILL_PACKS: readonly ProjectSkillPack[] = PACKS.map(row => row.pack);

/** A negative instruction naming even one bundled Skill wins over topic-based
 * suggestions. Match catalog IDs as either `code-review` or `code review`;
 * keep this bounded to known Skill names rather than interpreting arbitrary text. */
const negativeSkillTarget = ['skills?', 'skill\\s+packs?', 'ky\\s+nang',
  ...new Set(PACKS.flatMap(row => row.pack.skillIds))].map(name => name.replace(/-/g, '[-\\s]')).join('|');
const negativeSkillIntent = new RegExp(
  `\\b(?:no\\s+|without\\s+(?:(?:using|installing|suggesting)\\s+)?|` +
  `(?:do\\s+not|don't|dont|never|avoid)\\s+(?:(?:use|using|install|installing|suggest|suggesting|recommend|recommending|invoke|invoking)\\s+)?|` +
  `(?:khong|dung)\\s+(?:(?:can|dung|su\\s+dung|cai(?:\\s+dat)?|de\\s+xuat|goi\\s+y|chon)\\s+)?)` +
  `(?:any\\s+)?/?(?:${negativeSkillTarget})\\b`, 'i');

/** One bounded, deterministic recommendation. No auto invocation from topic,
 * no inference from tool output, and no extra skills on an explicit selection. */
export function recommendProjectSkillPack(authored: string): ProjectSkillPack | null {
  if (!authored.trim() || authored.length > 12_000 || /^\s*\/[a-z0-9]/i.test(authored)) return null;
  const text = authored.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd').replace(/[‘’]/g, "'");
  // Explicit choices are authoritative in either language. Accent folding makes
  // "đừng dùng kỹ năng" predictable alongside "không sử dụng skills".
  if (negativeSkillIntent.test(text)) return null;
  return PACKS.find(row => row.match.test(text))?.pack ?? null;
}

/** Metadata only. The exact approved catalog owns paths and revisions.
 * Excluded/non-implicit packages are not recommended or silently replaced. */
export function projectSkillPackAdvice(authored: string, skills: readonly LibrarySkill[]): string {
  const pack = recommendProjectSkillPack(authored);
  if (!pack) return '';
  const available = pack.skillIds.flatMap(id => {
    const matches = skills.filter(skill => skill.id === id);
    const skill = matches.length === 1 ? matches[0] : undefined;
    return skill?.allowImplicitInvocation && (skill.scope === 'managed' || skill.scope === 'repo')
      ? [`/${id} (${skill.path})`] : [];
  });
  const missing = pack.skillIds.filter(id => !skills.some(skill => skill.id === id));
  return [
    `# Advisory Project Skill Pack: ${pack.label}`,
    pack.reason + '. This is an app recommendation, not a permission or automatic invocation.',
    ...(available.length ? ['Available relevant Skills: ' + available.join('; ') + '. Give only the relevant approved reference to the assigned worker; read its body before use.'] : []),
    ...(missing.length ? ['Bundled suggestions not in this catalog: ' + missing.map(id => '/' + id).join(', ') + '. The user may review/install them in Skills; do not install automatically.'] : []),
    'Explicit selections and project skill settings win. External packages require explicit user review; no scripts or extra access are authorized.'
  ].join('\n');
}

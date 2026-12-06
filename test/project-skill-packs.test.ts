import { expect, it } from 'vitest';
import { PROJECT_SKILL_PACKS, projectSkillPackAdvice, recommendProjectSkillPack } from '../src/shared/project-skill-packs.js';
import { RECOMMENDED_SKILLS } from '../src/shared/recommended-skills.js';
import type { LibrarySkill } from '../src/shared/skills.js';

it('only suggests skill IDs that users can actually find in the bundled install catalog', () => {
  const available = new Set(RECOMMENDED_SKILLS.map(skill => skill.id));
  expect(PROJECT_SKILL_PACKS.map(pack => pack.id)).toEqual(['web-app', 'software', 'data', 'research']);
  for (const pack of PROJECT_SKILL_PACKS) {
    expect(new Set(pack.skillIds).size).toBe(pack.skillIds.length);
    expect(pack.skillIds.length).toBeGreaterThan(0);
    for (const id of pack.skillIds) expect(available.has(id), `Missing ${id} in ${pack.id}`).toBe(true);
  }
});

it('honors Vietnamese and English opt-outs even when project topic matches', () => {
  expect(recommendProjectSkillPack('Xây dựng ứng dụng web React')).toMatchObject({ id: 'web-app' });
  expect(recommendProjectSkillPack('Phân tích dữ liệu bằng SQL')).toMatchObject({ id: 'data' });
  expect(recommendProjectSkillPack('Build an Electron app, but do not use skills')).toBeNull();
  expect(recommendProjectSkillPack('Build a React website, but không sử dụng skills')).toBeNull();
  expect(recommendProjectSkillPack('Build a React website, đừng dùng kỹ năng')).toBeNull();
  expect(recommendProjectSkillPack('Build a React website, do not use code review')).toBeNull();
  expect(recommendProjectSkillPack('Build a React website, don’t use /code-review')).toBeNull();
  expect(recommendProjectSkillPack('Build a React website, avoid using skills')).toBeNull();
  expect(recommendProjectSkillPack('Build a React website, avoid using security-review')).toBeNull();
  expect(recommendProjectSkillPack('Xây dựng trang web React, không dùng code review')).toBeNull();
  expect(recommendProjectSkillPack('Xây dựng trang web React, đừng đề xuất kỹ năng')).toBeNull();
  expect(recommendProjectSkillPack('/code-review\nBuild a React website')).toBeNull();
});

it('describes approved available skills without invoking, installing, or trusting an unapproved source', () => {
  const installed = (id: string, scope: LibrarySkill['scope'], implicit: boolean): LibrarySkill => ({
    id, name: id, description: id, path: `/approved/${id}/SKILL.md`, source: scope === 'repo' ? 'repo-agents' : 'managed',
    scope, managed: scope === 'managed', allowImplicitInvocation: implicit
  });
  const advice = projectSkillPackAdvice('Build a React website', [
    installed('code-review', 'managed', true), installed('accessibility-review', 'repo', false),
    installed('test-first-bugfix', 'user', true)
  ]);
  expect(advice).toContain('/code-review (/approved/code-review/SKILL.md)');
  expect(advice).not.toContain('/accessibility-review (/approved/');
  expect(advice).not.toContain('/test-first-bugfix (/approved/');
  expect(advice).toContain('do not install automatically');
  expect(projectSkillPackAdvice('Build a React website without skills', [installed('code-review', 'managed', true)])).toBe('');
  expect(projectSkillPackAdvice('Build a React website, do not use code review', [installed('code-review', 'managed', true)])).toBe('');
});

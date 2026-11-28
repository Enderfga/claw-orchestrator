/**
 * skills/SKILL.md is read by every host that loads skills, each with its own
 * YAML parser. Its description is one single-quoted scalar: a quote inside it
 * must be doubled, or the frontmatter does not parse and the host does not
 * offer the skill at all.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';

const text = fs.readFileSync(new URL('../../skills/SKILL.md', import.meta.url), 'utf8');
const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';

describe('skills/SKILL.md frontmatter', () => {
  it('names the skill and quotes its description so that a YAML parser reads it whole', () => {
    expect(frontmatter).toMatch(/^name: claw-orchestrator$/m);
    const line = frontmatter.split('\n').find((l) => l.startsWith('description: '));
    expect(line).toBeDefined();
    const value = line!.slice('description: '.length);
    expect(value.startsWith("'") && value.endsWith("'")).toBe(true);
    // Inside single quotes a quote is written twice; a lone one ends the string.
    expect(value.slice(1, -1).replace(/''/g, '')).not.toContain("'");
  });
});

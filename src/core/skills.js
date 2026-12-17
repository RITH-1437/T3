import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { short } from './utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SKILLS_DIR = path.resolve(__dirname, '../../skills');
export const MAIN_AGENT_IDS = ['codex', 'claude', 'agy', 'gemini', 'opencode', 'clixad'];

function slugify(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseSkillMarkdown(raw, fallbackId) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const meta = {
    name: fallbackId,
    description: '',
    agents: [...MAIN_AGENT_IDS],
    enabled: true,
  };
  let body = text.trim();

  const fm = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fm) {
    const headerLines = fm[1].split('\n');
    for (const line of headerLines) {
      const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const k = m[1].trim().toLowerCase();
      const v = m[2].trim();
      if (k === 'name' && v) meta.name = v;
      else if (k === 'description') meta.description = v;
      else if (k === 'enabled') meta.enabled = v.toLowerCase() !== 'false';
      else if (k === 'agents') {
        const list = v.replace(/^\[|\]$/g, '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        meta.agents = list.includes('*') || list.includes('all') ? [...MAIN_AGENT_IDS] : list;
      }
    }
    body = fm[2].trim();
  }

  return {
    id: fallbackId,
    name: meta.name,
    description: meta.description,
    agents: meta.agents,
    enabled: meta.enabled,
    content: body,
  };
}

function serializeSkillMarkdown({ name, description, agents, enabled = true, content }) {
  const agentList = Array.isArray(agents) && agents.length
    ? agents.map(a => String(a).trim().toLowerCase()).filter(Boolean)
    : [...MAIN_AGENT_IDS];
  return [
    '---',
    `name: ${name}`,
    `description: ${String(description || '').replace(/\r?\n/g, ' ').trim()}`,
    `agents: ${agentList.join(', ')}`,
    `enabled: ${enabled !== false ? 'true' : 'false'}`,
    '---',
    String(content || '').trim(),
    '',
  ].join('\n');
}

export class SkillManager {
  constructor(skillsDir = DEFAULT_SKILLS_DIR) {
    this.skillsDir = path.resolve(skillsDir);
    fs.mkdirSync(this.skillsDir, { recursive: true });
  }

  list() {
    if (!fs.existsSync(this.skillsDir)) return [];
    const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true });
    const out = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skillFile = path.join(this.skillsDir, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      try {
        const raw = fs.readFileSync(skillFile, 'utf8');
        const parsed = parseSkillMarkdown(raw, ent.name);
        out.push({ ...parsed, filePath: skillFile });
      } catch {}
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id) {
    const slug = slugify(id);
    if (!slug) return null;
    const skillFile = path.join(this.skillsDir, slug, 'SKILL.md');
    if (!fs.existsSync(skillFile)) return null;
    const raw = fs.readFileSync(skillFile, 'utf8');
    return { ...parseSkillMarkdown(raw, slug), filePath: skillFile };
  }

  forAgent(agentId) {
    const baseId = String(agentId || '').toLowerCase().split('-')[0];
    return this.list().filter(s => {
      if (!s.enabled) return false;
      if (s.agents.includes(baseId) || s.agents.includes('*') || s.agents.includes('all')) return true;
      // Universal built-in skills assigned to all 3 original CLIs also apply to newly added main providers (gemini, opencode)
      return s.agents.includes('codex') && s.agents.includes('claude') && s.agents.includes('agy') && MAIN_AGENT_IDS.includes(baseId);
    });
  }

  save({ id, name, description = '', agents = MAIN_AGENT_IDS, enabled = true, content = '' }) {
    const slug = slugify(id || name);
    if (!slug) throw new Error('Valid skill name/id is required');
    const body = String(content || '').trim();
    if (!body) throw new Error('Skill instructions content is required');
    const dir = path.join(this.skillsDir, slug);
    const rel = path.relative(this.skillsDir, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Invalid skill id');

    const normalizedAgents = Array.isArray(agents)
      ? agents.map(a => String(a).trim().toLowerCase()).filter(a => MAIN_AGENT_IDS.includes(a))
      : [...MAIN_AGENT_IDS];
    const finalAgents = normalizedAgents.length ? [...new Set(normalizedAgents)] : [...MAIN_AGENT_IDS];

    fs.mkdirSync(dir, { recursive: true });
    const skillFile = path.join(dir, 'SKILL.md');
    fs.writeFileSync(skillFile, serializeSkillMarkdown({
      name: String(name || slug).trim(),
      description,
      agents: finalAgents,
      enabled,
      content: body,
    }), 'utf8');
    return this.get(slug);
  }

  remove(id) {
    const slug = slugify(id);
    if (!slug) throw new Error('Invalid skill id');
    const dir = path.join(this.skillsDir, slug);
    const rel = path.relative(this.skillsDir, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(dir)) {
      throw new Error(`Skill not found: ${id}`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return { removed: slug };
  }

  formatForPrompt(agentId, contextText = '', maxSkills = 5) {
    const list = this.forAgent(agentId);
    if (!list.length) return '';

    const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have', 'are', 'not', 'all', 'use', 'add', 'fix', 'run']);
    const ctxWords = new Set(
      String(contextText || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP.has(w))
    );
    const scored = list.map(s => {
      const nameLow = s.name.toLowerCase();
      const descLow = s.description.toLowerCase();
      const bodyLow = s.content.toLowerCase();
      let score = s.id === 't3-team-protocol' ? 1000 : (s.id === 't3-prompt-token-saver' ? 500 : 0);
      for (const w of ctxWords) {
        if (nameLow.includes(w)) score += 30;
        if (descLow.includes(w)) score += 15;
        if (bodyLow.includes(w)) score += 5;
      }
      return { s, score };
    });
    scored.sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name));
    const chosen = scored.slice(0, maxSkills).map(x => x.s);

    const lines = [`Active Agent Skills (${chosen.length}/${list.length} matched — follow strictly):`];
    for (const s of chosen) {
      lines.push(`- [${s.name}] ${short(s.content.replace(/\n+/g, ' '), 240)}`);
    }
    return lines.join('\n');
  }
}

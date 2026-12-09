import { parse } from 'yaml';
import { CodexOAuthError } from './codex/errors.mjs';
import { commandNames } from '../web/chat-commands.mjs';

export function parseSkill(source) {
  const error = () => new CodexOAuthError(400, 'SKILL.md memerlukan name, description, dan instruksi Markdown yang valid.', 'SKILL_INVALID');
  const match = /^\uFEFF?---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(source);
  if (!match || match[1].length > 5000 || !match[2].trim()) throw error();
  let fields;
  try { fields = parse(match[1], { maxAliasCount: 0 }); } catch { throw error(); }
  const { name, description } = fields || {};
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    commandNames.includes(name) || typeof description !== 'string' || !description.trim() || description.length > 1024) throw error();
  return { name, description: description.trim(), instructions: match[2].trim() };
}

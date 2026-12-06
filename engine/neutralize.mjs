// Model-free "neutralize PR head" step, run after the knowledge restore and
// before the model: removes every channel by which PR-head files could
// instruct or redirect the reviewer. Symlinks become placeholder files (a link
// could point at runner temp, the publish checkout, .git/config or /proc);
// CLAUDE.md, CLAUDE.local.md and AGENTS.md at any depth, nested .claude/ dirs,
// .ignore/.rgignore and .mcp.json/.claude.json are renamed *.pr-head; with
// provider copilot also the Gemini/Copilot instruction files, .agents/,
// .copilot/ and .gemini/ dirs, the agent dirs under .github/, and
// mcp.json/lsp.json (the sets below); the root .claude/settings*.json are
// removed (claude-code-action restores .claude/ from the base branch). Defence
// in depth: each provider also runs with its project config and custom
// instructions off (--setting-sources user and claudeMdExcludes;
// --no-custom-instructions). Logs counts only.
import { lstatSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Instruction files, and git config a HOME-relative or attribute lookup could
// load (.gitconfig, .gitattributes, .gitmodules; .config/git/ below).
const INSTRUCTION_FILES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.ignore', '.rgignore', '.gitignore', '.ripgreprc', '.mcp.json', '.claude.json', '.gitconfig', '.gitattributes', '.gitmodules']);
// Provider copilot only (Claude consumers keep reading these as plain files):
// the instruction files, agent config dirs at any depth, the Copilot dirs under
// .github/ (never .github/workflows; copilot/ holds repo settings that can
// pick the model or enable plugins), and server lists (mcp.json under .github/
// and .vscode/, lsp.json anywhere) that Copilot CLI or other agents may load.
const COPILOT_FILES = new Set(['GEMINI.md', 'copilot-instructions.md', 'lsp.json']);
const COPILOT_DIRS = new Set(['.agents', '.copilot', '.gemini']);
const GITHUB_AGENT_DIRS = new Set(['instructions', 'agents', 'skills', 'prompts', 'chatmodes', 'hooks', 'copilot']);
const MCP_PARENTS = new Set(['.github', '.vscode']);
const parentName = (dir) => dir.split('/').pop();

// .review-base is the trust checkout (cloned fresh by the action); anything
// else, .review-publish included, is PR content until replaced.
const DEFAULT_SKIP = ['.git', '.review-base'];
const PLACEHOLDER = 'pr-review: symlink removed from the PR head before review\n';

const moveAside = (p) => {
  rmSync(`${p}.pr-head`, { recursive: true, force: true });
  renameSync(p, `${p}.pr-head`);
};

export function neutralize(root, { skip = DEFAULT_SKIP, copilot = false } = {}) {
  const agentDir = (name, dir) => name === '.claude' || (copilot && (COPILOT_DIRS.has(name) || (GITHUB_AGENT_DIRS.has(name) && parentName(dir) === '.github')));
  const agentFile = (name, dir) => INSTRUCTION_FILES.has(name) || (copilot && (COPILOT_FILES.has(name) || (name === 'mcp.json' && MCP_PARENTS.has(parentName(dir)))));
  const counts = { symlinks: 0, renamed: 0, removed: 0 };
  const top = resolve(root);
  for (const f of ['settings.json', 'settings.local.json']) {
    const p = join(top, '.claude', f);
    try {
      if (lstatSync(p)) {
        rmSync(p, { force: true });
        counts.removed++;
      }
    } catch {
      // absent
    }
  }
  const walk = (dir, depth) => {
    for (const name of readdirSync(dir)) {
      if (depth === 0 && skip.includes(name)) continue;
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        unlinkSync(p);
        writeFileSync(p, PLACEHOLDER);
        counts.symlinks++;
      } else if (st.isDirectory()) {
        // Every .claude, the root one too: claude-code-action snapshots the PR's
        // root .claude into .claude-pr/ (a nested .claude) before restoring base's.
        if (agentDir(name, dir) || (name === 'git' && dir.endsWith('/.config'))) {
          moveAside(p);
          counts.renamed++;
          walk(`${p}.pr-head`, depth + 1);
        } else walk(p, depth + 1);
      } else if (agentFile(name, dir)) {
        moveAside(p);
        counts.renamed++;
      }
    }
  };
  walk(top, 0);
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const copilot = process.env.PR_REVIEW_PROVIDER === 'copilot';
    const r = neutralize(process.argv[2] ?? '.', { ...(process.argv[3] ? { skip: [...DEFAULT_SKIP, ...process.argv[3].split(',')] } : {}), copilot });
    console.log(`neutralize: ${r.symlinks} symlink(s) replaced, ${r.renamed} instruction file(s)/dir(s) set aside, ${r.removed} settings file(s) removed`);
  } catch (err) {
    // Fail the job: reviewing a tree that could not be neutralized is unsafe.
    console.log(`::error::pr-review neutralize failed (${err?.code ?? 'error'})`);
    process.exitCode = 1;
  }
}

/**
 * @anthropic-agents/agent-memory
 *
 * Persistent, file-based memory system for AI agents.
 * Store, recall, and consolidate memories across conversations.
 *
 * Features:
 * - File-based persistence (no database required)
 * - MEMORY.md index with topic files
 * - Four-type memory taxonomy (user, feedback, project, reference)
 * - LLM-powered relevance-based recall
 * - AutoDream: nightly memory consolidation from daily logs
 * - Memory extraction from conversations
 *
 * Extracted from a production AI coding agent used by thousands of developers.
 */

import { readFile, writeFile, readdir, mkdir, stat } from "fs/promises";
import { join, basename, dirname } from "path";

// ─── Types ───────────────────────────────────────────────────────────

export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryEntry {
  /** Unique filename (e.g., "user_prefers_typescript.md") */
  filename: string;
  /** Absolute path to the memory file */
  filePath: string;
  /** Short title */
  name: string;
  /** One-line description */
  description: string;
  /** Memory type */
  type: MemoryType;
  /** Full content of the memory file */
  content?: string;
  /** Last modified time */
  mtimeMs: number;
}

export interface MemoryHeader {
  filename: string;
  filePath: string;
  name: string;
  description: string;
  type: MemoryType;
  mtimeMs: number;
}

export interface RelevantMemory {
  path: string;
  mtimeMs: number;
  content: string;
}

export interface MemorySystemConfig {
  /** Directory to store memory files */
  memoryDir: string;
  /** Name of the index file (default: MEMORY.md) */
  indexFileName?: string;
  /** Max lines in the index file before truncation (default: 200) */
  maxIndexLines?: number;
  /** Max bytes in the index file (default: 25000) */
  maxIndexBytes?: number;
  /** LLM function for relevance search (optional — enables smart recall) */
  llmQuery?: (prompt: string, system: string) => Promise<string>;
}

// ─── Constants ───────────────────────────────────────────────────────

const DEFAULT_INDEX_NAME = "MEMORY.md";
const DEFAULT_MAX_INDEX_LINES = 200;
const DEFAULT_MAX_INDEX_BYTES = 25_000;

const MEMORY_FRONTMATTER_TEMPLATE = `---
name: "<title>"
description: "<one-line description>"
type: "<user|feedback|project|reference>"
---`;

const MEMORY_TYPE_DESCRIPTIONS: Record<MemoryType, string> = {
  user: "Facts about the user: their role, preferences, communication style, expertise, and how they like to work.",
  feedback:
    "Corrections, praise, or guidance the user has given about your behavior — things you should repeat, avoid, or adjust.",
  project:
    "Context about the current project that is NOT derivable from the codebase: deadlines, design decisions, deployment targets, external dependencies.",
  reference:
    "Useful reference information: common commands, API patterns, configuration snippets the user wants you to remember.",
};

// ─── Memory System ───────────────────────────────────────────────────

export class MemorySystem {
  private config: Required<MemorySystemConfig>;

  constructor(config: MemorySystemConfig) {
    this.config = {
      memoryDir: config.memoryDir,
      indexFileName: config.indexFileName ?? DEFAULT_INDEX_NAME,
      maxIndexLines: config.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES,
      maxIndexBytes: config.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES,
      llmQuery: config.llmQuery ?? (async () => ""),
    };
  }

  /**
   * Initialize the memory directory (creates it if it doesn't exist).
   */
  async init(): Promise<void> {
    await mkdir(this.config.memoryDir, { recursive: true });
  }

  /**
   * Save a new memory to its own file and update the index.
   */
  async saveMemory(entry: {
    name: string;
    description: string;
    type: MemoryType;
    content: string;
    filename?: string;
  }): Promise<string> {
    await this.init();

    const filename =
      entry.filename ??
      `${entry.type}_${slugify(entry.name)}.md`;
    const filePath = join(this.config.memoryDir, filename);

    // Build file content with frontmatter
    const fileContent = [
      "---",
      `name: "${entry.name}"`,
      `description: "${entry.description}"`,
      `type: "${entry.type}"`,
      "---",
      "",
      entry.content,
    ].join("\n");

    await writeFile(filePath, fileContent, "utf-8");

    // Update the index
    await this.addToIndex(entry.name, filename, entry.description);

    return filePath;
  }

  /**
   * Load and return the MEMORY.md index content (truncated if too large).
   */
  async loadIndex(): Promise<{ content: string; wasTruncated: boolean }> {
    const indexPath = join(this.config.memoryDir, this.config.indexFileName);

    try {
      const raw = await readFile(indexPath, "utf-8");
      return this.truncateIndex(raw);
    } catch {
      return {
        content: `Your ${this.config.indexFileName} is currently empty. When you save new memories, they will appear here.`,
        wasTruncated: false,
      };
    }
  }

  /**
   * Scan all memory files and return their headers (without loading full content).
   */
  async scanMemories(): Promise<MemoryHeader[]> {
    try {
      const entries = await readdir(this.config.memoryDir, {
        withFileTypes: true,
      });

      const memories: MemoryHeader[] = [];

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        if (entry.name === this.config.indexFileName) continue;

        const filePath = join(this.config.memoryDir, entry.name);
        try {
          const content = await readFile(filePath, "utf-8");
          const header = parseFrontmatter(content);
          const fileStat = await stat(filePath);

          if (header) {
            memories.push({
              filename: entry.name,
              filePath,
              name: header.name,
              description: header.description,
              type: header.type as MemoryType,
              mtimeMs: fileStat.mtimeMs,
            });
          }
        } catch {
          // Skip files that can't be read
        }
      }

      return memories;
    } catch {
      return [];
    }
  }

  /**
   * Find memories relevant to a query using LLM-powered selection.
   * Falls back to keyword matching if no LLM function is configured.
   */
  async findRelevant(
    query: string,
    maxResults = 5
  ): Promise<RelevantMemory[]> {
    const memories = await this.scanMemories();
    if (memories.length === 0) return [];

    let selectedFilenames: string[];

    if (this.config.llmQuery) {
      selectedFilenames = await this.llmSelectMemories(
        query,
        memories,
        maxResults
      );
    } else {
      selectedFilenames = this.keywordSelectMemories(
        query,
        memories,
        maxResults
      );
    }

    // Load content for selected memories
    const results: RelevantMemory[] = [];
    for (const filename of selectedFilenames) {
      const memory = memories.find((m) => m.filename === filename);
      if (!memory) continue;

      try {
        const content = await readFile(memory.filePath, "utf-8");
        results.push({
          path: memory.filePath,
          mtimeMs: memory.mtimeMs,
          content,
        });
      } catch {
        // Skip if can't read
      }
    }

    return results;
  }

  /**
   * Delete a memory file and remove its entry from the index.
   */
  async deleteMemory(filename: string): Promise<void> {
    const filePath = join(this.config.memoryDir, filename);
    const { unlink } = await import("fs/promises");

    try {
      await unlink(filePath);
    } catch {
      // File may already be gone
    }

    // Remove from index
    await this.removeFromIndex(filename);
  }

  /**
   * Build the system prompt section for memory.
   * This gives the LLM instructions on how to use the memory system.
   */
  async buildSystemPrompt(): Promise<string> {
    const { content } = await this.loadIndex();
    const dir = this.config.memoryDir;

    const lines = [
      "# Agent Memory",
      "",
      `You have a persistent, file-based memory system at \`${dir}\`.`,
      "",
      "Build up this memory over time so future conversations have context about:",
      "- Who the user is and how they prefer to work",
      "- Corrections or feedback they've given",
      "- Project context not derivable from the codebase",
      "- Useful reference information",
      "",
      "## Memory Types",
      "",
      ...Object.entries(MEMORY_TYPE_DESCRIPTIONS).map(
        ([type, desc]) => `- **${type}**: ${desc}`
      ),
      "",
      "## How to Save Memories",
      "",
      "Write each memory to its own file with this frontmatter format:",
      "",
      "```",
      MEMORY_FRONTMATTER_TEMPLATE,
      "```",
      "",
      `Then add a one-line pointer in \`${this.config.indexFileName}\`:`,
      "`- [Title](filename.md) — one-line description`",
      "",
      "## What NOT to Save",
      "",
      "- Information derivable from the current codebase (code patterns, architecture)",
      "- Temporary task-specific notes (use a plan or task list instead)",
      "- Verbatim code snippets (reference the file path instead)",
      "",
      `## ${this.config.indexFileName}`,
      "",
      content,
    ];

    return lines.join("\n");
  }

  // ─── Private Methods ────────────────────────────────────────────

  private async addToIndex(
    name: string,
    filename: string,
    description: string
  ): Promise<void> {
    const indexPath = join(this.config.memoryDir, this.config.indexFileName);
    const entry = `- [${name}](${filename}) — ${description}`;

    let existing = "";
    try {
      existing = await readFile(indexPath, "utf-8");
    } catch {
      // Index doesn't exist yet
    }

    // Check if entry already exists (by filename)
    const lines = existing.split("\n");
    const existingIdx = lines.findIndex((l) => l.includes(`(${filename})`));
    if (existingIdx >= 0) {
      lines[existingIdx] = entry;
      await writeFile(indexPath, lines.join("\n"), "utf-8");
    } else {
      const newContent = existing.trim()
        ? `${existing.trim()}\n${entry}\n`
        : `${entry}\n`;
      await writeFile(indexPath, newContent, "utf-8");
    }
  }

  private async removeFromIndex(filename: string): Promise<void> {
    const indexPath = join(this.config.memoryDir, this.config.indexFileName);

    try {
      const content = await readFile(indexPath, "utf-8");
      const lines = content
        .split("\n")
        .filter((l) => !l.includes(`(${filename})`));
      await writeFile(indexPath, lines.join("\n"), "utf-8");
    } catch {
      // Index doesn't exist
    }
  }

  private truncateIndex(raw: string): {
    content: string;
    wasTruncated: boolean;
  } {
    const trimmed = raw.trim();
    const lines = trimmed.split("\n");
    const lineCount = lines.length;
    const byteCount = trimmed.length;

    const wasLineTruncated = lineCount > this.config.maxIndexLines;
    const wasByteTruncated = byteCount > this.config.maxIndexBytes;

    if (!wasLineTruncated && !wasByteTruncated) {
      return { content: trimmed, wasTruncated: false };
    }

    let truncated = wasLineTruncated
      ? lines.slice(0, this.config.maxIndexLines).join("\n")
      : trimmed;

    if (truncated.length > this.config.maxIndexBytes) {
      const cutAt = truncated.lastIndexOf("\n", this.config.maxIndexBytes);
      truncated = truncated.slice(0, cutAt > 0 ? cutAt : this.config.maxIndexBytes);
    }

    return {
      content:
        truncated +
        `\n\n> WARNING: ${this.config.indexFileName} is too large (${lineCount} lines, ${formatBytes(byteCount)}). Only part was loaded. Keep entries concise.`,
      wasTruncated: true,
    };
  }

  private async llmSelectMemories(
    query: string,
    memories: MemoryHeader[],
    maxResults: number
  ): Promise<string[]> {
    const manifest = memories
      .map((m) => `- ${m.filename}: ${m.name} — ${m.description}`)
      .join("\n");

    const system = `You are selecting memories that will be useful for processing a user's query. Return a JSON object with a "selected_memories" array of filenames (up to ${maxResults}). Only include memories you are certain will be helpful.`;

    const prompt = `Query: ${query}\n\nAvailable memories:\n${manifest}`;

    try {
      const response = await this.config.llmQuery(prompt, system);
      const parsed = JSON.parse(response);
      if (Array.isArray(parsed.selected_memories)) {
        const validNames = new Set(memories.map((m) => m.filename));
        return parsed.selected_memories.filter((f: string) =>
          validNames.has(f)
        );
      }
    } catch {
      // Fall back to keyword matching
    }

    return this.keywordSelectMemories(query, memories, maxResults);
  }

  private keywordSelectMemories(
    query: string,
    memories: MemoryHeader[],
    maxResults: number
  ): string[] {
    const queryWords = query.toLowerCase().split(/\s+/);

    const scored = memories.map((m) => {
      const text =
        `${m.name} ${m.description} ${m.filename}`.toLowerCase();
      let score = 0;
      for (const word of queryWords) {
        if (text.includes(word)) score++;
      }
      return { filename: m.filename, score };
    });

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults)
      .map((s) => s.filename);
  }
}

// ─── Memory Consolidator (AutoDream) ─────────────────────────────

export interface ConsolidatorConfig {
  /** Directory containing daily log files */
  logsDir: string;
  /** Directory for consolidated memory files */
  memoryDir: string;
  /** LLM function for consolidation */
  llmQuery: (prompt: string, system: string) => Promise<string>;
}

/**
 * AutoDream: Consolidate daily log files into structured topic memories.
 * Run this periodically (e.g., nightly) to distill raw logs.
 */
export class MemoryConsolidator {
  constructor(private config: ConsolidatorConfig) {}

  /**
   * Read all daily log files and consolidate into topic-based memory files.
   */
  async consolidate(): Promise<{ filesCreated: number; filesUpdated: number }> {
    const logs = await this.readLogs();
    if (logs.length === 0) return { filesCreated: 0, filesUpdated: 0 };

    const combined = logs.map((l) => `## ${l.date}\n${l.content}`).join("\n\n");

    const system = `You are a memory consolidation agent. Read the daily logs and extract distinct memories. Output a JSON object with a "memories" array, each containing: name, description, type (user|feedback|project|reference), content.`;

    const response = await this.config.llmQuery(combined, system);

    let memories: Array<{
      name: string;
      description: string;
      type: MemoryType;
      content: string;
    }>;

    try {
      const parsed = JSON.parse(response);
      memories = parsed.memories ?? [];
    } catch {
      return { filesCreated: 0, filesUpdated: 0 };
    }

    const memSystem = new MemorySystem({
      memoryDir: this.config.memoryDir,
      llmQuery: this.config.llmQuery,
    });
    await memSystem.init();

    let created = 0;
    let updated = 0;

    for (const mem of memories) {
      const filename = `${mem.type}_${slugify(mem.name)}.md`;
      const filePath = join(this.config.memoryDir, filename);

      try {
        await stat(filePath);
        updated++;
      } catch {
        created++;
      }

      await memSystem.saveMemory({ ...mem, filename });
    }

    return { filesCreated: created, filesUpdated: updated };
  }

  private async readLogs(): Promise<
    Array<{ date: string; content: string }>
  > {
    const logs: Array<{ date: string; content: string }> = [];

    try {
      const years = await readdir(this.config.logsDir, {
        withFileTypes: true,
      });
      for (const year of years) {
        if (!year.isDirectory()) continue;
        const months = await readdir(join(this.config.logsDir, year.name), {
          withFileTypes: true,
        });
        for (const month of months) {
          if (!month.isDirectory()) continue;
          const files = await readdir(
            join(this.config.logsDir, year.name, month.name),
            { withFileTypes: true }
          );
          for (const file of files) {
            if (!file.name.endsWith(".md")) continue;
            const content = await readFile(
              join(
                this.config.logsDir,
                year.name,
                month.name,
                file.name
              ),
              "utf-8"
            );
            logs.push({
              date: file.name.replace(".md", ""),
              content,
            });
          }
        }
      }
    } catch {
      // Logs dir may not exist
    }

    return logs.sort((a, b) => a.date.localeCompare(b.date));
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 40);
}

function parseFrontmatter(
  content: string
): { name: string; description: string; type: string } | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const name = frontmatter.match(/name:\s*["']?(.+?)["']?\s*$/m)?.[1];
  const description = frontmatter.match(
    /description:\s*["']?(.+?)["']?\s*$/m
  )?.[1];
  const type = frontmatter.match(/type:\s*["']?(.+?)["']?\s*$/m)?.[1];

  if (!name || !description || !type) return null;
  return { name, description, type };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)}MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)}KB`;
  return `${bytes}B`;
}

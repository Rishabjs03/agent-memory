# @anthropic-agents/agent-memory

> Persistent, file-based memory system for AI agents.

Extracted from a production AI coding agent. Store, recall, and consolidate memories across conversations — no database required.

## Features

- 📁 **File-based persistence** — human-readable `.md` files, no vector DB
- 📇 **MEMORY.md index** — lightweight index with topic file pointers
- 🧠 **LLM-powered recall** — relevance-based memory selection via side-query
- 🌙 **AutoDream consolidation** — distill daily logs into structured memories
- 📝 **Four-type taxonomy** — user, feedback, project, reference
- 🔧 **System prompt builder** — ready-to-use prompt for any LLM agent

## Install

```bash
npm install @anthropic-agents/agent-memory
```

## Quick Start

```typescript
import { MemorySystem } from '@anthropic-agents/agent-memory';

const memory = new MemorySystem({
  memoryDir: './.agent/memory',
  // Optional: provide LLM function for smart recall
  llmQuery: async (prompt, system) => {
    const response = await anthropic.messages.create({
      model: 'claude-3-5-haiku-20241022',
      system,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 256,
    });
    return response.content[0].text;
  },
});

await memory.init();

// Save a memory
await memory.saveMemory({
  name: 'User prefers TypeScript',
  description: 'The user always wants code examples in TypeScript, not JavaScript',
  type: 'user',
  content: 'When writing code examples or generating code, always use TypeScript with proper type annotations.',
});

// Find relevant memories for a query
const relevant = await memory.findRelevant('write a React component');

// Build the system prompt section
const systemPrompt = await memory.buildSystemPrompt();
```

## Memory Types

| Type | What to Store |
|------|--------------|
| `user` | Facts about the user: role, preferences, expertise |
| `feedback` | Corrections or guidance the user has given |
| `project` | Context NOT derivable from code: deadlines, decisions |
| `reference` | Common commands, API patterns to remember |

## AutoDream: Memory Consolidation

Run nightly to distill daily logs into structured memories:

```typescript
import { MemoryConsolidator } from '@anthropic-agents/agent-memory';

const consolidator = new MemoryConsolidator({
  logsDir: './.agent/memory/logs',
  memoryDir: './.agent/memory',
  llmQuery: async (prompt, system) => {
    // Your LLM call here
  },
});

const { filesCreated, filesUpdated } = await consolidator.consolidate();
console.log(`Created ${filesCreated}, updated ${filesUpdated} memory files`);
```

## How Memories are Stored

```
.agent/memory/
├── MEMORY.md              ← Index (loaded into every conversation)
├── user_prefers_ts.md     ← Topic file
├── feedback_no_emojis.md  ← Topic file
├── project_deadline.md    ← Topic file
└── logs/                  ← Daily logs (for AutoDream)
    └── 2024/
        └── 03/
            └── 2024-03-15.md
```

Each memory file uses frontmatter:

```markdown
---
name: "User prefers TypeScript"
description: "Always use TypeScript for code examples"
type: "user"
---

When writing code examples, always use TypeScript with proper type annotations.
```

## License

MIT

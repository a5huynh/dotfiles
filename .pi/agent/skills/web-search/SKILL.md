---
name: web-search
description: Search the web and extract page content. Use for quick lookups, such as finding a page, verifying a fact, or getting current information from the internet. For API references from docs.rs, the Rust std lib, man pages or MDN, use dev-docs; for a multi-source researched report, use deep-research.
---

# Web Search

Search the web and extract page content using DuckDuckGo (no API key needed) or Brave Search API.

## Setup

```bash
cd ~/.pi/agent/skills/web-search && npm install
```

## Search

```bash
# DuckDuckGo (default, no API key needed)
node ~/.pi/agent/skills/web-search/search.mjs "your query"

# Brave Search (set BRAVE_API_KEY env var first)
BRAVE_API_KEY=your-key node ~/.pi/agent/skills/web-search/search.mjs "your query" --engine brave

# Limit results
node ~/.pi/agent/skills/web-search/search.mjs "your query" --limit 5
```

## Extract Page Content

```bash
node ~/.pi/agent/skills/web-search/content.mjs "https://example.com"
```

## Configuration

- `BRAVE_API_KEY` — Required for Brave Search (default engine)
- Default engine: Brave Search
- Fallback: DuckDuckGo (no key needed, use `--engine ddg`)

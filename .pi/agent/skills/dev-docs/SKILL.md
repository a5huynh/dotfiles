---
name: dev-docs
description: Look up programming documentation from docs.rs (Rust crates), Rust std lib, man pages, and MDN Web Docs. Use when needing API references, function signatures, or usage examples.
---

# Documentation Lookup

Fetch and display documentation from common programming sources.

## Setup

```bash
cd ~/.pi/agent/skills/dev-docs && npm install
```

## Usage

```bash
# Rust crate docs (from docs.rs)
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs crate <crate-name>
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs crate <crate-name> <item>

# Rust std lib docs
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs std <module::path>

# Man pages (local)
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs man <command>

# MDN Web Docs
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs mdn <api-name>
```

## Examples

```bash
# Crate overview
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs crate zellij-tile
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs crate serde

# Specific item in a crate
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs crate tokio Runtime
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs crate zellij-tile ZellijPlugin

# Rust std lib
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs std collections::HashMap
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs std fs
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs std option::Option

# Man pages
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs man grep
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs man cargo

# MDN Web Docs
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs mdn fetch
node ~/.pi/agent/skills/dev-docs/fetch-docs.mjs mdn WebSocket
```

## Notes

- Crate docs use the latest published version on docs.rs
- Item lookup tries common Rust type prefixes (struct, enum, trait, fn, macro) automatically
- Output is truncated to ~8KB to keep context manageable
- Use the web-search skill for broader queries not covered by these sources

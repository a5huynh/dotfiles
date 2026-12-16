#!/usr/bin/env node

// Fetch and extract documentation from common sources
// Usage: fetch-docs.mjs <source> <query>
//
// Sources:
//   crate <name> [item]       - Rust crate docs from docs.rs
//   std <module::path>        - Rust std lib docs
//   man <command>              - Man page (local)
//   mdn <api-name>            - MDN Web Docs

import { request, Agent } from "undici";

const agent = new Agent({ maxRedirections: 5 });

const args = process.argv.slice(2);
const source = args[0];
const query = args.slice(1).join(" ");

if (!source || !query) {
  console.error(`Usage: fetch-docs.mjs <source> <query>

Sources:
  crate <name> [item]       Rust crate docs from docs.rs
  std <module::path>        Rust std lib docs
  man <command>             Man page (local)
  mdn <api-name>           MDN Web Docs`);
  process.exit(1);
}

function stripHtml(html) {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "")
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, "")
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<h[1-6][^>]*>/gi, "## ")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<code[^>]*>/gi, "`")
    .replace(/<\/code>/gi, "`")
    .replace(/<pre[^>]*>/gi, "\n```\n")
    .replace(/<\/pre>/gi, "\n```\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fetchUrl(url) {
  const { statusCode, body } = await request(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; pi-agent/1.0)" },
    dispatcher: agent,
  });
  if (statusCode >= 400) {
    throw new Error(`HTTP ${statusCode} for ${url}`);
  }
  return await body.text();
}

async function fetchCrate(query) {
  const parts = query.split(/\s+/);
  const crateName = parts[0];
  const item = parts[1] || "";

  // docs.rs uses underscores in paths, not hyphens
  const cratePath = crateName.replace(/-/g, "_");

  if (item) {
    const itemPath = item.replace(/::/g, "/");
    const prefixes = ["struct", "enum", "trait", "fn", "macro", "type", "constant"];
    const pathParts = itemPath.split("/");
    const lastPart = pathParts.pop();
    const basePath = pathParts.length > 0 ? pathParts.join("/") + "/" : "";

    for (const prefix of ["", ...prefixes.map(p => p + ".")]) {
      const tryUrl = `https://docs.rs/${crateName}/latest/${cratePath}/${basePath}${prefix}${lastPart}.html`;
      try {
        const html = await fetchUrl(tryUrl);
        const content = stripHtml(html);
        const mainStart = content.indexOf("##");
        const trimmed = mainStart > 0 ? content.substring(mainStart) : content;
        console.log(`Source: ${tryUrl}\n`);
        console.log(trimmed.substring(0, 8000));
        return;
      } catch {
        continue;
      }
    }
    console.error(`Could not find docs for ${crateName}::${item}`);
    console.error(`Try: https://docs.rs/${crateName}/latest/${cratePath}/`);
    process.exit(1);
  } else {
    const url = `https://docs.rs/${crateName}/latest/${cratePath}/index.html`;
    const html = await fetchUrl(url);
    const content = stripHtml(html);
    console.log(`Source: ${url}\n`);
    console.log(content.substring(0, 8000));
  }
}

async function fetchStd(query) {
  const path = query.replace(/::/g, "/");
  // Try module index first, then specific items
  const urls = [
    `https://doc.rust-lang.org/std/${path}/index.html`,
    `https://doc.rust-lang.org/std/${path}.html`,
  ];

  // Also try with type prefixes for the last segment
  const parts = path.split("/");
  const last = parts.pop();
  const base = parts.length > 0 ? parts.join("/") + "/" : "";
  for (const prefix of ["struct", "enum", "trait", "fn", "macro", "type", "constant"]) {
    urls.push(`https://doc.rust-lang.org/std/${base}${prefix}.${last}.html`);
  }

  for (const url of urls) {
    try {
      const html = await fetchUrl(url);
      const content = stripHtml(html);
      console.log(`Source: ${url}\n`);
      console.log(content.substring(0, 8000));
      return;
    } catch {
      continue;
    }
  }
  console.error(`Could not find std docs for: ${query}`);
  console.error(`Try: https://doc.rust-lang.org/std/?search=${encodeURIComponent(query)}`);
  process.exit(1);
}

async function fetchMan(command) {
  const { execSync } = await import("child_process");
  try {
    const output = execSync(`man ${command} | col -b`, {
      encoding: "utf-8",
      timeout: 5000,
      maxBuffer: 100 * 1024,
    });
    console.log(output.substring(0, 8000));
  } catch {
    console.error(`No man page found for: ${command}`);
    process.exit(1);
  }
}

async function fetchMdn(query) {
  const searchUrl = `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(query)}&locale=en-US`;
  const { body } = await request(searchUrl);
  const data = await body.json();

  if (!data.documents || data.documents.length === 0) {
    console.error(`No MDN results for: ${query}`);
    process.exit(1);
  }

  // Fetch the top result
  const doc = data.documents[0];
  const docUrl = `https://developer.mozilla.org${doc.mdn_url}`;
  const html = await fetchUrl(docUrl);
  const content = stripHtml(html);

  console.log(`Source: ${docUrl}\n`);
  console.log(content.substring(0, 8000));
}

try {
  switch (source) {
    case "crate":
      await fetchCrate(query);
      break;
    case "std":
      await fetchStd(query);
      break;
    case "man":
      await fetchMan(query);
      break;
    case "mdn":
      await fetchMdn(query);
      break;
    default:
      console.error(`Unknown source: ${source}. Use: crate, std, man, mdn`);
      process.exit(1);
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

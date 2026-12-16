#!/usr/bin/env node

// Web search via DuckDuckGo HTML or Brave Search API

import { request } from "undici";

const args = process.argv.slice(2);
let query = "";
let engine = "brave";
let limit = 10;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--engine" && args[i + 1]) {
    engine = args[++i];
  } else if (args[i] === "--limit" && args[i + 1]) {
    limit = parseInt(args[++i], 10);
  } else if (!args[i].startsWith("--")) {
    query = args[i];
  }
}

if (!query) {
  console.error("Usage: search.mjs <query> [--engine ddg|brave] [--limit N]");
  process.exit(1);
}

async function searchDDG(query, limit) {
  // Use DuckDuckGo HTML search
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const { body } = await request(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; pi-agent/1.0)",
    },
  });
  const html = await body.text();

  const results = [];
  // Parse result blocks from DDG HTML
  const resultRegex = /<a rel="nofollow" class="result__a" href="([^"]*)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let match;
  while ((match = resultRegex.exec(html)) !== null && results.length < limit) {
    const rawUrl = match[1];
    const title = match[2].replace(/<[^>]+>/g, "").trim();
    const snippet = match[3].replace(/<[^>]+>/g, "").trim();

    // DDG wraps URLs in a redirect; extract the actual URL
    let finalUrl = rawUrl;
    const uddgMatch = rawUrl.match(/uddg=([^&]+)/);
    if (uddgMatch) {
      finalUrl = decodeURIComponent(uddgMatch[1]);
    }

    results.push({ title, url: finalUrl, snippet });
  }
  return results;
}

async function searchBrave(query, limit) {
  const apiKey = process.env.BRAVE_API_KEY;
  if (!apiKey) {
    console.error("Error: BRAVE_API_KEY environment variable is required for Brave engine");
    process.exit(1);
  }
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
  const { body } = await request(url, {
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
  });
  const data = await body.json();
  return (data.web?.results || []).slice(0, limit).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.description,
  }));
}

try {
  const results = engine === "brave" ? await searchBrave(query, limit) : await searchDDG(query, limit);

  if (results.length === 0) {
    console.log("No results found.");
  } else {
    for (const r of results) {
      console.log(`## ${r.title}`);
      console.log(`URL: ${r.url}`);
      console.log(`${r.snippet}\n`);
    }
  }
} catch (err) {
  console.error("Search failed:", err.message);
  process.exit(1);
}

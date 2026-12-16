#!/usr/bin/env node

// Extract readable text content from a web page

import { request } from "undici";

const url = process.argv[2];

if (!url) {
  console.error("Usage: content.mjs <url>");
  process.exit(1);
}

try {
  const { body } = await request(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; pi-agent/1.0)",
    },

  });
  const html = await body.text();

  // Strip scripts, styles, and HTML tags to get readable text
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<nav[\s\S]*?<\/nav>/gi, "")
    .replace(/<footer[\s\S]*?<\/footer>/gi, "")
    .replace(/<header[\s\S]*?<\/header>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

  // Truncate to ~50KB to stay within context limits
  if (text.length > 50000) {
    text = text.slice(0, 50000) + "\n\n[Content truncated at 50KB]";
  }

  console.log(text);
} catch (err) {
  console.error("Failed to fetch content:", err.message);
  process.exit(1);
}

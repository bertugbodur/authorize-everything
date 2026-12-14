#!/usr/bin/env node
// Looks for things that must never be committed: real-looking keys and tokens, private keys,
// personal paths and e-mail addresses, and files that are meant to stay local.
// Test keys are allowed when they look like TEST_TOKEN_xxx. No dependencies, no network.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

export const RULES = [
  { name: "Meta/Facebook access token", re: /\bEAA[A-Za-z0-9]{40,}/ },
  { name: "Instagram access token", re: /\bIG[A-Za-z]{1,2}[A-Za-z0-9_-]{60,}/ },
  { name: "Anthropic key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI-style key", re: /\bsk-[A-Za-z0-9]{32,}/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "private key block", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { name: "JSON web token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "key with a long literal value", re: /\b(?:access_token|refresh_token|client_secret|app_secret|api_key|apikey|secret|password|passwd|token)\b["']?\s*[:=]\s*["'][A-Za-z0-9_\-/+=.]{24,}["']/i },
  { name: "personal path", re: /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)(?!you\b|user\b|name\b|me\b|runner\b|<)[A-Za-z0-9._-]+[\\/]/ },
  { name: "e-mail address", re: /(?<!\/\/[^\s@]{0,64})\b[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.(?:com|org)\b|anthropic\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
];

// A line is fine when it is clearly a made-up value.
const FAKE = /TEST_TOKEN_|TEST_SECRET_|\bfake\b|\bexample\b|\bplaceholder\b|\bdummy\b|xxxx|<[A-Za-z_ -]+>/i;

export const FORBIDDEN_FILES = [/(^|\/)\.env(\.|$)/, /\.token$/, /-DEVIR\.md$/, /(^|\/)connections\.json$/, /\.pem$/, /\.p12$/];

export function scanText(text, file = "(text)") {
  const found = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.length > 4000) line = line.slice(0, 4000);
    for (const rule of RULES) {
      if (rule.re.test(line) && !FAKE.test(line)) found.push({ file, line: i + 1, rule: rule.name });
    }
  });
  return found;
}

export function scanFiles(files, read = (f) => readFileSync(f)) {
  const found = [];
  for (const f of files) {
    const norm = f.replace(/\\/g, "/");
    if (FORBIDDEN_FILES.some((re) => re.test(norm))) found.push({ file: f, line: 0, rule: "file that must stay local" });
    let buf;
    try {
      buf = read(f);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // binary (images)
    found.push(...scanText(buf.toString("utf8"), f));
  }
  return found;
}

function listFiles() {
  // Tracked files plus new files that are not ignored, i.e. exactly what a commit would contain.
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\0").filter(Boolean).filter((f) => {
    try {
      return statSync(f).isFile() && statSync(f).size < 5 * 1024 * 1024;
    } catch {
      return false;
    }
  });
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/scan-secrets.mjs")) {
  const files = listFiles();
  const found = scanFiles(files);
  if (found.length) {
    // Never print the matching text itself: it may be the secret.
    for (const f of found) console.error(`${f.file}${f.line ? `:${f.line}` : ""}  ${f.rule}`);
    console.error(`\n${found.length} problem(s) in ${files.length} files. Remove them (and rotate anything that was real).`);
    process.exit(1);
  }
  console.log(`secret scan: ${files.length} files, nothing found`);
}

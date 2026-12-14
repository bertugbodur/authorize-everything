import { decide } from "./pretooluse.js";

// Reads the hook input from stdin and prints the decision. Never prints anything but the decision JSON.
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const out = decide(Buffer.concat(chunks).toString("utf8").slice(0, 1_000_000));
if (out !== null) process.stdout.write(out);

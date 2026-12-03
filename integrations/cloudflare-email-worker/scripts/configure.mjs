import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import jsonc from "jsonc-parser";

const configPath = new URL("../wrangler.jsonc", import.meta.url);
const usage = "Usage: npm run configure -- <OpenAgentInbox HTTPS webhook URL>";

async function run() {
  const [argument, extra] = process.argv.slice(2);
  if (argument === "--help" || argument === "-h") {
    console.log(usage);
    return;
  }
  if (extra || (!argument && !process.stdin.isTTY)) throw new Error(usage);

  let input = argument;
  if (!input) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      input = (await prompt.question("OpenAgentInbox HTTPS webhook URL: ")).trim();
    } finally {
      prompt.close();
    }
  }

  let endpoint;
  try {
    endpoint = new URL(input);
  } catch {
    throw new Error("Provide the HTTPS URL from your Cloudflare inbound connection.");
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.href.includes("?")
    || endpoint.href.includes("#") || endpoint.hostname.endsWith(".invalid")) {
    throw new Error("Provide an HTTPS webhook URL without credentials, query parameters, or a fragment.");
  }

  const source = await readFile(configPath, "utf8");
  const errors = [];
  const config = jsonc.parse(source, errors, { allowTrailingComma: true });
  if (errors.length || typeof config?.vars !== "object" || !config.vars || Array.isArray(config.vars)) {
    throw new Error("wrangler.jsonc needs a valid vars object.");
  }
  const edits = jsonc.modify(source, ["vars", "OAI_WEBHOOK_URL"], endpoint.href, { formattingOptions: { tabSize: 2, insertSpaces: true } });
  await writeFile(configPath, jsonc.applyEdits(source, edits));
  console.log(`Saved OAI_WEBHOOK_URL in wrangler.jsonc.
Run these commands from the Worker directory:
  npx wrangler secret put OAI_WEBHOOK_SECRET
  npx wrangler deploy
Paste the secret from the same OpenAgentInbox inbound connection when Wrangler prompts you.`);
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Worker configuration failed.");
  process.exitCode = 1;
}

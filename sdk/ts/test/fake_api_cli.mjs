// CLI for other-language tests: node fake_api_cli.mjs <mode>  -> prints "URL <url>" and serves until stdin closes.
import { startFakeApi } from "./fake_api.mjs";
const s = await startFakeApi({ mode: process.argv[2] ?? "good" });
console.log("URL " + s.url);
process.stdin.resume();
process.stdin.on("end", () => s.close().then(() => process.exit(0)));

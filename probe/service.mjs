import { appendFileSync } from "node:fs";
import http from "node:http";
import { bowout } from "../src/index.mjs";
const [file, stuck, sigs, title] = process.argv.slice(2);
const t = () => new Date().toISOString().slice(14, 23);
appendFileSync(file, `${t()} start\n`);
const server = http.createServer((_, res) => res.end()).listen(0);
bowout({ limit: "20s", signals: sigs.split(",") })
  .step("server", () => server.close())
  .step("slow", async () => { for (let i = 0; i < Number(stuck) * 4; i++) { appendFileSync(file, `${t()} alive\n`); await new Promise(r => setTimeout(r, 250)); } })
  .step("last", () => appendFileSync(file, `${t()} done ${title}\n`));
process.on("exit", c => appendFileSync(file, `${t()} exit ${c}\n`));
appendFileSync(file, `${t()} ready\n`);

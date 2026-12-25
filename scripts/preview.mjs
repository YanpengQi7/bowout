// Draws docs/preview.svg, the README picture, from the shops in docs/index.html.
import { readFileSync, writeFileSync } from "node:fs";

const page = readFileSync(new URL("../docs/index.html", import.meta.url), "utf8");
const drawing = page.slice(page.indexOf("const person ="), page.indexOf("// The same rule"));
const shop = new Function(`${drawing}; return shop;`)();
const escape = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
const mono = 'font-family="ui-monospace, SF Mono, Menlo, Consolas, monospace" font-size="11.5"';

function panel(x, id, wall, sign, state, label, time, lines) {
  const art = shop(id, wall, sign).trim().replace("<svg ", `<svg class="${state}" x="${x}" y="24" width="420" height="304" `);
  const text = lines.map(([line, bad], i) => `<text xml:space="preserve" x="${x + 14}" y="${394 + i * 19}" ${mono} fill="${bad ? "#c0392b" : "#2a2723"}"${bad ? ' font-weight="700"' : ""}>${escape(line)}</text>`).join("");
  return `${art}<text x="${x}" y="356" font-family="system-ui, sans-serif" font-size="15" fill="#b9c3bb">${label}</text><text x="${x + 420}" y="356" text-anchor="end" font-family="Avenir Next Condensed, Arial Narrow, sans-serif" font-size="26" font-weight="600" fill="#f6ecd6">${time}</text><rect x="${x}" y="370" width="420" height="132" fill="#fbf5e6"/>${text}`;
}

writeFileSync(new URL("../docs/preview.svg", import.meta.url), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 526" role="img" aria-label="Two shops at closing time. The one without a time limit was killed after 30 seconds and says nothing. The one with bowout closed after 8 seconds and printed which step was stuck.">
<style>
  .open { display: none; } .home .dark, .stamp { opacity: 0; } .killed .stamp { opacity: 1; } .killed .dark { opacity: .82; } .glow { opacity: 0; }
  .killed .shutter, .served .person { display: none; } .lamp { fill: #ff5a47; }
</style>
<rect width="920" height="526" rx="8" fill="#22343a"/>
${panel(24, "plain", "#a8492f", "NO LIMIT", "killed served", "Without a time limit", "30.0s", [["SIGTERM received"], ["(no output)"], ["Killed after 30s. Exit code 137.", true], ["Nothing says which step was stuck."]])}
${panel(476, "bow", "#2c6e5c", "BOWOUT", "home served", "With bowout", "8.0s", [["bowout: SIGTERM, closing 3 steps in at most 8s"], ["  ✓ stop taking requests  0.2s"], ["  ✓ finish running jobs   1.4s"], ["  ✗ save to the database  stuck, gave up after 6.4s", true], ["    still connected to 10.0.4.12:5432"], ["bowout: exiting after 8s, 1 step did not finish"]])}
</svg>
`);

// Builds src/catalog.json from the PWA's data.js (single source of truth for chapters).
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../../data.js", import.meta.url), "utf8");
const window = {};
vm.runInNewContext(source, { window });
const catalog = {
  domains: window.STUDY_DOMAINS,
  programs: window.STUDY_PROGRAM,
  weekTemplates: window.WEEK_TEMPLATES,
  sessionSlots: window.SESSION_SLOTS,
};
writeFileSync(new URL("../src/catalog.json", import.meta.url), `${JSON.stringify(catalog, null, 2)}\n`);
const chapters = catalog.programs.reduce((n, p) => n + (p.blocks || []).reduce((m, b) => m + (b.items || []).length, 0), 0);
console.log(`catalog: ${catalog.domains.length} domains, ${catalog.programs.length} programs, ${chapters} chapters`);

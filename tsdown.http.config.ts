import { defineConfig } from "tsdown";

// dist/http.js next to the files of `pnpm build`: createServer reads dist/dashboard.html and dist/year-card.html
export default defineConfig({
  entry: ["src/http.ts"],
  format: ["esm"],
  platform: "node",
  dts: false,
  fixedExtension: false,
  clean: false,
  deps: { alwaysBundle: [/.*/], onlyBundle: false },
});

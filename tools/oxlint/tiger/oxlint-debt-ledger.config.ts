import { defineConfig } from "oxlint";

export default defineConfig({
  jsPlugins: [
    {
      name: "tiger-debt",
      specifier: "./oxlint-plugin-debt-ledger.ts",
    },
  ],
  rules: { "tiger-debt/debt-ledger": "error" },
});

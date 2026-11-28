import { flue } from "@flue/vite";
import { workflowTransformPlugin } from "@workflow/rollup";
import { defineConfig } from "vite";

export default defineConfig({
  // workflowTransformPlugin: gives app code the IDs of the durable workflows it starts (workflows/*.ts).
  plugins: [flue(), workflowTransformPlugin()],
  build: {
    rollupOptions: {
      onwarn(warning, warn) {
        // Flue registers 'use agent' modules itself; the bundler's directive notice is noise.
        if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.message.includes("use agent")) return;
        warn(warning);
      },
    },
  },
});

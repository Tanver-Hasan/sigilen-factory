import { flue } from "@flue/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [flue()],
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

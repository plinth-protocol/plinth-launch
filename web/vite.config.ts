import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: { target: "es2022", outDir: "dist", sourcemap: false },
  define: { "process.env.NODE_DEBUG": "false" },
});

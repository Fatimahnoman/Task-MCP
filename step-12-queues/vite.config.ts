import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

const target = process.env.WIDGET || "orders-table";

export default defineConfig({
  root: "widgets",
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "dist",
    emptyOutDir: false,
    rollupOptions: {
      input: `widgets/${target}.html`,
    },
  },
});

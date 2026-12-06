import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In dev, /api goes to the API on its own port, the same way the
// production server sends it to the api service.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: process.env.API_URL ?? "http://localhost:8080",
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});

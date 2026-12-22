import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const taskApiUrl = process.env.TASK_API_URL ?? `http://localhost:${process.env.API_PORT ?? "3000"}`;
const proxy: Record<string, ProxyOptions> = {
  "/tasks": { target: taskApiUrl },
  "/demo": { target: taskApiUrl },
  "/experiments": { target: taskApiUrl },
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, strictPort: true, proxy },
  preview: { port: 4173, strictPort: true, proxy },
});

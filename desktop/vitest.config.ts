import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/{renderer,main}/**/*.test.{ts,tsx}"],
    environment: "node",
    reporters: ["default"],
  },
});

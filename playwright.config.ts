import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/browser",
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:4792",
    channel: process.env.WORKSHOP_CHROME_CHANNEL || undefined,
  },
  webServer: {
    command: 'WORKSHOP_DATA="$(mktemp -d -t workshop-browser)" WORKSHOP_PORT=4792 pnpm start',
    url: "http://127.0.0.1:4792",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});

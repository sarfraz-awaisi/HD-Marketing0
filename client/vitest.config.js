import react from "@vitejs/plugin-react";
// Files run side by side: on all processors in CI, on 60% of them on a
// computer someone is working on.
export default {
  plugins: [react()],
  envDir: false,
  test: {
    environment: "jsdom",
    setupFiles: ["./tests/setup.js"],
    maxWorkers: process.env.CI ? "100%" : "60%",
    testTimeout: 15000,
  },
};

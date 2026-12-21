// Every test file has its own process and its own in-memory database, so
// files run side by side: on all processors in CI, on 60% of them on a
// computer someone is working on. The time limits allow for that: a file's
// database takes several seconds to start on a busy machine.
export default {
  envDir: false,
  test: {
    environment: "node",
    maxWorkers: process.env.CI ? "100%" : "60%",
    testTimeout: 30000,
    hookTimeout: 120000,
  },
};

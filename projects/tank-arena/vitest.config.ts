import { configDefaults, defineConfig } from "vitest/config";

// Off Linux a decision's hard cap is a wall-clock vm timeout; beside the tournament-heavy files a saturated CPU trips it.
const WALL_CLOCK_FILES = [
  "tests/sandbox.test.ts",
  "tests/tactical.test.ts",
  "tests/contracts.test.ts",
  "tests/validation-limits.test.ts",
  "tests/sandbox-hardening.test.ts",
  "tests/cpu-caps.test.ts",
  "tests/seat-isolation.test.ts"
];

export default defineConfig({
  test: {
    environment: "node",
    // Timing-dependent outcomes then do not depend on how fast the test host is; cpu-calibration.test.ts measures.
    env: { CPU_SCALE: "1" },
    testTimeout: 30000,
    projects: [
      { extends: true, test: { name: "suite", include: ["tests/**/*.test.ts"], exclude: [...configDefaults.exclude, ...WALL_CLOCK_FILES] } },
      // After the rest, one file at a time.
      {
        extends: true,
        test: { name: "wall-clock", include: WALL_CLOCK_FILES, sequence: { groupOrder: 1 }, poolOptions: { forks: { singleFork: true } } }
      }
    ]
  }
});

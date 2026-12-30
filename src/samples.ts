// Wrangler bundles .txt imports as strings (see globals.d.ts), so samples/ is the single source of truth.
import gradleDep from "../samples/gradle-dependency-conflict.txt";
import bazelCache from "../samples/bazel-cache-miss.txt";
import flaky from "../samples/flaky-test.txt";
import oom from "../samples/gradle-oom-killed.txt";

export interface Sample {
  id: string;
  title: string;
  hint: string; // what a good triage should conclude (shown nowhere in the UI; used by evals/tests)
  log: string;
}

export const SAMPLES: Record<string, Sample> = {
  "gradle-dependency-conflict": {
    id: "gradle-dependency-conflict",
    title: "Gradle dependency conflict",
    hint: "DEPENDENCY_RESOLUTION: jackson-bom pins databind 2.15.2 strictly while ingest-client needs 2.18.0",
    log: gradleDep,
  },
  "bazel-cache-miss": {
    id: "bazel-cache-miss",
    title: "Bazel cache miss → CI timeout",
    hint: "CACHE_MISS: stamped genrule (BUILD_TIMESTAMP) invalidates ~2.6k downstream actions; remote cache flaky",
    log: bazelCache,
  },
  "flaky-test": {
    id: "flaky-test",
    title: "Flaky concurrency test",
    hint: "FLAKY_TEST: Thread.sleep(50) race in OrderServiceTest; failOnPassedAfterRetry fails the build",
    log: flaky,
  },
  "gradle-oom-killed": {
    id: "gradle-oom-killed",
    title: "Gradle daemon OOM-killed",
    hint: "OUT_OF_MEMORY: Xmx6g + 8 workers on a 7 GB runner; kernel OOM killer (exit 137)",
    log: oom,
  },
};

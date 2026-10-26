import { PREFIX } from "../../launcher/shared/diagnostic-event.cjs";

// Runtime diagnostics and `[chatgpt-web]` operational logs fill thousands of stderr lines per run
// and hide test failures. Only this process's default console sink drops them: tests that assert
// on these lines replace or spy on console methods themselves and still receive every call.
// Set WEB2HARNESS_TEST_DIAGNOSTICS=1 to print them.
if (process.env.WEB2HARNESS_TEST_DIAGNOSTICS !== "1") {
  const runtimeLog = (value: unknown) => typeof value === "string"
    && (value.startsWith(PREFIX) || value.startsWith("[chatgpt-web] "));
  for (const method of ["log", "info", "warn", "error"] as const) {
    const sink = console[method];
    console[method] = (...args: unknown[]) => { if (!runtimeLog(args[0])) sink.apply(console, args); };
  }
}

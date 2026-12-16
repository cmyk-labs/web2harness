// Shared by the launcher and the broker without loading Playwright in the error decoder.
export const launcherCdpFailureMessages = {
  launcher_cdp_endpoint_unavailable: "The launcher browser CDP endpoint is unavailable.",
  launcher_cdp_attach_failed: "Playwright could not attach to the launcher browser over CDP.",
} as const;

export class LauncherCdpConnectionError extends Error {
  readonly status = 502;
  readonly errorType = "server_error";
  readonly retryable = false;
  constructor(readonly code: keyof typeof launcherCdpFailureMessages, cause: unknown) {
    super(launcherCdpFailureMessages[code], { cause });
    this.name = "LauncherCdpConnectionError";
  }
}

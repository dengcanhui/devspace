// Bash integration tests are opt-in on Windows because the default launcher may be the WSL shim.
// Set DEVSPACE_RUN_BASH_INTEGRATION=1 when a working Bash runtime is configured.
export const bashIntegrationSkip =
  process.platform === "win32" && process.env.DEVSPACE_RUN_BASH_INTEGRATION !== "1"
    ? "Bash integration tests are opt-in on Windows; set DEVSPACE_RUN_BASH_INTEGRATION=1 when Bash is configured."
    : false;

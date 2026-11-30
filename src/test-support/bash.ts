const MISSING_BASH_PATTERNS = [
  /No bash shell found/i,
  /execvpe\\(\\/bin\\/bash\\) failed: No such file or directory/i,
];

export function isBashRuntimeUnavailable(message: string): boolean {
  return MISSING_BASH_PATTERNS.some((pattern) => pattern.test(message));
}

const MISSING_BASH_PATTERNS = [
  /execvpe\(\/bin\/bash\) failed: No such file or directory/i,
  /No bash shell found/i,
  /spawn bash(?:\.exe)? ENOENT/i,
];

export function isBashRuntimeUnavailable(message: string): boolean {
  return MISSING_BASH_PATTERNS.some((pattern) => pattern.test(message));
}

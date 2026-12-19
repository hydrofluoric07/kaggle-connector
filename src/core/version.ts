/**
 * Minimal version comparison for extension versions ("2025.9.1",
 * "2025.0.0-insider", ...). The repository deliberately avoids a semver
 * dependency; only major/minor ordering matters here.
 */
export function versionAtLeast(version: string, major: number, minor: number): boolean {
  const match = /^\s*v?(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) {
    return false;
  }
  const actualMajor = Number(match[1]);
  const actualMinor = Number(match[2]);
  if (actualMajor !== major) {
    return actualMajor > major;
  }
  return actualMinor >= minor;
}

/**
 * Compare two `major.minor.patch` version strings (ignoring leading `v` and
 * prerelease/build suffixes). Invalid values default to `0.0.0`.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemverTuple(a);
  const right = parseSemverTuple(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) {
      return left[i] > right[i] ? 1 : -1;
    }
  }
  return 0;
}

function parseSemverTuple(version: string): [number, number, number] {
  const match = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? '');
  if (!match) {
    return [0, 0, 0];
  }
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')];
}

// Modules Go itself keeps away from the public proxy (GONOPROXY, else GOPRIVATE): their paths are not sent anywhere.
// A pattern is a comma-separated glob that matches the leading elements of a module path, as in the Go command.

const element = (glob: string) => new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);

export function isPrivateModule(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const patterns = (env.GONOPROXY || env.GOPRIVATE || '').split(',').map((p) => p.trim().replace(/\/$/, '')).filter(Boolean);
  const parts = name.split('/');
  return patterns.some((pattern) => {
    const globs = pattern.split('/');
    return globs.length <= parts.length && globs.every((g, i) => element(g).test(parts[i]));
  });
}

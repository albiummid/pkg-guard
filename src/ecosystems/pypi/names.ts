// Python project names (PEP 503): case and runs of `-`, `_` and `.` do not tell two names apart.

export const isProjectName = (name: string): boolean => /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name);
export const normalizeName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');

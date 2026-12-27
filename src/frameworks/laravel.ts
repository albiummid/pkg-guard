// Laravel on Composer. The first-party packages (Sanctum, Tinker, ...) do not require `laravel/framework` but the `illuminate/*`
// components it replaces, so those names are what moves together with the framework.
import type { FrameworkPack } from './pack';

export const laravelPack: FrameworkPack = {
  id: 'laravel',
  name: 'Laravel',
  ecosystem: 'Packagist',
  package: 'laravel/framework',
  requiredAs: (name) => name.startsWith('illuminate/'),
  endOfLife: {
    product: 'laravel',
    // release lines are majors from Laravel 6 on, and minors before
    cycle(version) {
      const m = /^v?(\d+)(?:\.(\d+))?/.exec(version);
      if (!m) return undefined;
      return Number(m[1]) >= 6 ? m[1] : `${m[1]}.${m[2] ?? 0}`;
    },
  },
};

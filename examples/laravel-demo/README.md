# Laravel demo project

An intentionally out-of-date Laravel 10 project for trying Pkg Guard's Composer support (preview). **Do not use these dependencies in real projects**: they carry known vulnerabilities on purpose.

The files are a copy of the project the sidecar tests scan (`src/test/fixtures/mock/composer/project`). `composer.lock` is written by hand and cut down to a few packages: it is enough to scan, not to run `composer install` from.

| Dependency | Shows |
|---|---|
| `guzzlehttp/guzzle` 7.4.0 | direct vulnerabilities, an Update that stays exact, a transitive vulnerability in `guzzlehttp/psr7` |
| `laravel/framework` ^10.0 | vulnerabilities, end of life, a major update that needs a newer PHP than `^8.1` |
| `laravel/sanctum`, `laravel/tinker` | companion updates of a framework major |
| `swiftmailer/swiftmailer` | abandoned package, with its replacement |
| `phpunit/phpunit` | vulnerability in a `require-dev` dependency |

`app/Http/FetchRates.php` imports from the vulnerable packages, for Import warnings.

The editors do not open `composer.json` yet. From the repository root:

```bash
pnpm cli core compile
pnpm cli check examples/laravel-demo/composer.json
```

Advisories and latest versions change over time, so what you see will drift from the table.

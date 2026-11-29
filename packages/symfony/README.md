# marc14444/symfony-query-autopsy

Lightweight **dev-only Symfony 6.3+ / 7.x & Doctrine DBAL 3/4 / ORM** bundle that records executed SQL statements into `.query-autopsy/traces.jsonl` so **QueryAutopsy** (`@query-autopsy/cli`, `@query-autopsy/mcp`, and the VS Code Trace Explorer) can pinpoint silent **N+1 bursts**, slow queries, and unindexed scans with zero production overhead.

---

## Installation (Dev-Only Recommended)

```bash
composer require --dev marc14444/symfony-query-autopsy
```

If Symfony Flex does not register it automatically, enable the bundle only for `dev` and `test` in `config/bundles.php`:

```php
<?php

return [
    // ...
    QueryAutopsy\Symfony\QueryAutopsyBundle::class => ['dev' => true, 'test' => true],
];
```

Nothing else is required! On the next HTTP request or `bin/console` run in `dev`, QueryAutopsy attaches `doctrine.middleware` automatically (supporting **Doctrine ORM / DQL**, **`QueryBuilder`**, **`NativeQuery`**, and raw **DBAL** across DBAL `^3.6` and `^4.0`) and flushes sanitized traces to `.query-autopsy/traces.jsonl`.

---

## Configuration (Optional)

Create `config/packages/dev/query_autopsy.yaml` only if you want to customize defaults:

```yaml
query_autopsy:
  enabled: null                 # Auto-enabled only in dev/test; prod blocked by default
  allow_production: false       # Never attach middleware in prod/production unless explicitly true
  trace_path: '%kernel.project_dir%/.query-autopsy/traces.jsonl'
  redact_bindings: true         # Strips bound values & scrubs string literals as '[REDACTED]'
  max_trace_bytes: 5242880      # Auto-rotates traces.jsonl -> traces.jsonl.1 at 5 MiB
  max_buffer_entries: 2000      # Bounded per-request memory buffer
  ignore_patterns:
    - doctrine_migration_versions
```

---

## Console Integration (`bin/console query:autopsy`)

Analyze captured traces or run static/EXPLAIN CI gates straight from Symfony Console:

```bash
# Detect N+1 bursts & slow queries from .query-autopsy/traces.jsonl
php bin/console query:autopsy trace

# Pair traces with read-only EXPLAIN against local MySQL / PostgreSQL
php bin/console query:autopsy trace --explain-top=5 --uri="$DATABASE_URL"

# Fail CI on critical N+1 bursts / SARIF upload
php bin/console query:autopsy trace --fail-on=critical --format=sarif

# Static safety check over PHP Doctrine repositories & SQL files
php bin/console query:autopsy check --dir=src/ --engine=mysql
```

> **Security**: `bin/console query:autopsy --uri=...` strips plaintext DSNs out of process arguments and passes them via `QUERY_AUTOPSY_URI` inside the subprocess environment. Trace flushes auto-generate `.query-autopsy/.gitignore` (`*.jsonl` / `*.ndjson`) and reject symlinks.

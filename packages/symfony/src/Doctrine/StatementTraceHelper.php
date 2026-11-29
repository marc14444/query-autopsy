<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Doctrine;

use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;

/**
 * Shared recording helper used by DBAL 3 and DBAL 4 statement wrappers
 * so timing and trace emission logic stay single-sourced.
 */
final class StatementTraceHelper
{
    /** @var array<int|string, mixed> */
    private array $bindings = [];

    public function __construct(
        private readonly string $sql,
        private readonly JsonlTraceWriter $writer,
        private readonly string $engine,
    ) {
    }

    public function recordBinding(int|string $param, mixed $value): void
    {
        $this->bindings[$param] = $value;
    }

    /**
     * @template T
     * @param callable(): T $executor
     * @param array<int|string, mixed>|null $inlineParams
     * @return T
     */
    public function executeTimed(callable $executor, ?array $inlineParams = null): mixed
    {
        $startedAtNs = hrtime(true);
        try {
            return $executor();
        } finally {
            $elapsedMs = (hrtime(true) - $startedAtNs) / 1_000_000;
            $effectiveBindings = $inlineParams !== null && $inlineParams !== []
                ? $inlineParams
                : $this->bindings;
            $this->writer->record($this->sql, $effectiveBindings, $elapsedMs, $this->engine);
        }
    }
}

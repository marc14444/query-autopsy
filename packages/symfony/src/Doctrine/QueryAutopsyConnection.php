<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Doctrine;

use Doctrine\DBAL\Driver\Connection;
use Doctrine\DBAL\Driver\Middleware\AbstractConnectionMiddleware;
use Doctrine\DBAL\Driver\Result;
use Doctrine\DBAL\Driver\Statement;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
use ReflectionMethod;
use ReflectionNamedType;

final class QueryAutopsyConnection extends AbstractConnectionMiddleware
{
    private static ?bool $dbal4Cache = null;

    public function __construct(
        Connection $wrappedConnection,
        private readonly JsonlTraceWriter $writer,
        private readonly string $engine,
    ) {
        parent::__construct($wrappedConnection);
    }

    public function prepare(string $sql): Statement
    {
        $inner = parent::prepare($sql);
        if (self::isDbal4()) {
            return new QueryAutopsyDbal4Statement($inner, $sql, $this->writer, $this->engine);
        }

        return new QueryAutopsyDbal3Statement($inner, $sql, $this->writer, $this->engine);
    }

    public function query(string $sql): Result
    {
        $startedAtNs = hrtime(true);
        try {
            return parent::query($sql);
        } finally {
            $elapsedMs = (hrtime(true) - $startedAtNs) / 1_000_000;
            $this->writer->record($sql, [], $elapsedMs, $this->engine);
        }
    }

    public function exec(string $sql): int
    {
        $startedAtNs = hrtime(true);
        try {
            return (int) parent::exec($sql);
        } finally {
            $elapsedMs = (hrtime(true) - $startedAtNs) / 1_000_000;
            $this->writer->record($sql, [], $elapsedMs, $this->engine);
        }
    }

    private static function isDbal4(): bool
    {
        if (self::$dbal4Cache !== null) {
            return self::$dbal4Cache;
        }

        $method = new ReflectionMethod(Statement::class, 'bindValue');
        $returnType = $method->getReturnType();
        self::$dbal4Cache = $returnType instanceof ReflectionNamedType && $returnType->getName() === 'void';

        return self::$dbal4Cache;
    }
}

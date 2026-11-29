<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Doctrine;

use Doctrine\DBAL\Driver\Middleware\AbstractStatementMiddleware;
use Doctrine\DBAL\Driver\Result;
use Doctrine\DBAL\Driver\Statement;
use Doctrine\DBAL\ParameterType;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;

/**
 * Doctrine DBAL 4.x Statement wrapper (`bindValue(...): void`, `execute(): Result`).
 */
final class QueryAutopsyDbal4Statement extends AbstractStatementMiddleware
{
    private readonly StatementTraceHelper $helper;

    public function __construct(
        Statement $wrappedStatement,
        string $sql,
        JsonlTraceWriter $writer,
        string $engine,
    ) {
        parent::__construct($wrappedStatement);
        $this->helper = new StatementTraceHelper($sql, $writer, $engine);
    }

    public function bindValue(
        int|string $param,
        mixed $value,
        ParameterType $type = ParameterType::STRING,
    ): void {
        $this->helper->recordBinding($param, $value);
        parent::bindValue($param, $value, $type);
    }

    public function execute(): Result
    {
        return $this->helper->executeTimed(fn (): Result => parent::execute());
    }
}

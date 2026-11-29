<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Doctrine;

use Doctrine\DBAL\Driver\Middleware\AbstractStatementMiddleware;
use Doctrine\DBAL\Driver\Result;
use Doctrine\DBAL\Driver\Statement;
use Doctrine\DBAL\ParameterType;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;

/**
 * Doctrine DBAL 3.x Statement wrapper (`bindValue(...): bool`, `execute($params = null): Result`).
 */
final class QueryAutopsyDbal3Statement extends AbstractStatementMiddleware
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

    public function bindValue($param, $value, $type = ParameterType::STRING): bool
    {
        if (is_int($param) || is_string($param)) {
            $this->helper->recordBinding($param, $value);
        }
        return parent::bindValue($param, $value, $type);
    }

    /**
     * @param mixed $params
     */
    public function execute($params = null): Result
    {
        $inline = is_array($params) ? $params : null;
        return $this->helper->executeTimed(
            fn (): Result => parent::execute($params),
            $inline,
        );
    }
}

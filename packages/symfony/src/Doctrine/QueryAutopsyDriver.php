<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Doctrine;

use Doctrine\DBAL\Driver;
use Doctrine\DBAL\Driver\Connection;
use Doctrine\DBAL\Driver\Middleware\AbstractDriverMiddleware;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
use SensitiveParameter;

final class QueryAutopsyDriver extends AbstractDriverMiddleware
{
    private readonly Driver $innerDriver;

    public function __construct(
        Driver $wrappedDriver,
        private readonly JsonlTraceWriter $writer,
    ) {
        parent::__construct($wrappedDriver);
        $this->innerDriver = $wrappedDriver;
    }

    /**
     * @param array<string, mixed> $params
     */
    public function connect(#[SensitiveParameter] array $params): Connection
    {
        $engine = JsonlTraceWriter::detectEngineFromDriver($this->innerDriver, $params);
        return new QueryAutopsyConnection(parent::connect($params), $this->writer, $engine);
    }
}

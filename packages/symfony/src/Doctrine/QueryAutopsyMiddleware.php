<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Doctrine;

use Doctrine\DBAL\Driver;
use Doctrine\DBAL\Driver\Middleware;
use QueryAutopsy\Symfony\EnvironmentGuard;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;

final class QueryAutopsyMiddleware implements Middleware
{
    /**
     * @param list<string> $allowedEnvironments
     */
    public function __construct(
        private readonly JsonlTraceWriter $writer,
        private readonly string $environment = 'dev',
        private readonly mixed $enabledSetting = null,
        private readonly bool $allowProduction = false,
        private readonly array $allowedEnvironments = ['dev', 'test', 'local', 'testing'],
    ) {
    }

    public function wrap(Driver $driver): Driver
    {
        $runtimeEnabled = $_ENV['QUERY_AUTOPSY_ENABLED'] ?? $_SERVER['QUERY_AUTOPSY_ENABLED'] ?? $this->enabledSetting;
        if (
            !EnvironmentGuard::shouldEnable(
                $runtimeEnabled,
                $this->allowProduction,
                $this->environment,
                $this->allowedEnvironments,
            )
        ) {
            return $driver;
        }

        return new QueryAutopsyDriver($driver, $this->writer);
    }
}

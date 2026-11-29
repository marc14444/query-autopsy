<?php

declare(strict_types=1);

namespace Doctrine\DBAL\Driver {
    interface Result {}

    interface Statement
    {
        public function bindValue(
            int|string $param,
            mixed $value,
            \Doctrine\DBAL\ParameterType $type = \Doctrine\DBAL\ParameterType::STRING,
        ): void;

        public function execute(): Result;
    }

    interface Connection
    {
        public function prepare(string $sql): Statement;
        public function query(string $sql): Result;
        public function exec(string $sql): int|string;
    }

    interface Middleware
    {
        public function wrap(\Doctrine\DBAL\Driver $driver): \Doctrine\DBAL\Driver;
    }
}

namespace Doctrine\DBAL {
    enum ParameterType
    {
        case NULL;
        case INTEGER;
        case STRING;
        case LARGE_OBJECT;
        case BOOLEAN;
        case BINARY;
    }

    interface Driver
    {
        /** @param array<string, mixed> $params */
        public function connect(array $params): Driver\Connection;
    }
}

namespace Doctrine\DBAL\Driver\Middleware {
    use Doctrine\DBAL\Driver;
    use Doctrine\DBAL\Driver\Connection;
    use Doctrine\DBAL\Driver\Result;
    use Doctrine\DBAL\Driver\Statement;
    use Doctrine\DBAL\ParameterType;

    abstract class AbstractDriverMiddleware implements Driver
    {
        public function __construct(private Driver $wrappedDriver) {}
        public function connect(array $params): Connection { return $this->wrappedDriver->connect($params); }
    }

    abstract class AbstractConnectionMiddleware implements Connection
    {
        public function __construct(private Connection $wrappedConnection) {}
        public function prepare(string $sql): Statement { return $this->wrappedConnection->prepare($sql); }
        public function query(string $sql): Result { return $this->wrappedConnection->query($sql); }
        public function exec(string $sql): int|string { return $this->wrappedConnection->exec($sql); }
    }

    abstract class AbstractStatementMiddleware implements Statement
    {
        public function __construct(private Statement $wrappedStatement) {}
        public function bindValue(int|string $param, mixed $value, ParameterType $type = ParameterType::STRING): void
        {
            $this->wrappedStatement->bindValue($param, $value, $type);
        }
        public function execute(): Result { return $this->wrappedStatement->execute(); }
    }
}

namespace QueryAutopsy\Symfony\Tests {
    use Doctrine\DBAL\Driver;
    use Doctrine\DBAL\Driver\Connection;
    use Doctrine\DBAL\Driver\Result;
    use Doctrine\DBAL\Driver\Statement;
    use Doctrine\DBAL\ParameterType;
    use QueryAutopsy\Symfony\Doctrine\QueryAutopsyMiddleware;
    use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
    use RuntimeException;

    $srcDir = dirname(__DIR__) . '/src';
    spl_autoload_register(static function (string $class) use ($srcDir): void {
        $prefix = 'QueryAutopsy\\Symfony\\';
        if (!str_starts_with($class, $prefix)) {
            return;
        }
        $relative = substr($class, strlen($prefix));
        $file = $srcDir . '/' . str_replace('\\', '/', $relative) . '.php';
        if (is_file($file)) {
            require_once $file;
        }
    });

    $tmpDir = sys_get_temp_dir() . '/qa-symfony-dbal4-' . bin2hex(random_bytes(6));
    @mkdir($tmpDir, 0750, true);
    $tracePath = $tmpDir . '/.query-autopsy/traces.jsonl';

    try {
        $writer = new JsonlTraceWriter($tracePath, redactBindings: false, basePath: $tmpDir);
        $dummyResult = new class implements Result {};
        $driver = new class ($dummyResult) implements Driver {
            public function __construct(private Result $result) {}
            public function connect(array $params): Connection
            {
                return new class ($this->result) implements Connection {
                    public function __construct(private Result $result) {}
                    public function prepare(string $sql): Statement
                    {
                        return new class ($this->result) implements Statement {
                            public function __construct(private Result $result) {}
                            public function bindValue(int|string $param, mixed $value, ParameterType $type = ParameterType::STRING): void {}
                            public function execute(): Result { return $this->result; }
                        };
                    }
                    public function query(string $sql): Result { return $this->result; }
                    public function exec(string $sql): int|string { return '12'; }
                };
            }
        };

        $middleware = new QueryAutopsyMiddleware($writer, 'dev');
        $conn = $middleware->wrap($driver)->connect(['driver' => 'pdo_mysql']);

        $stmt = $conn->prepare('SELECT id FROM etudiants WHERE matricule = ?');
        $stmt->bindValue(1, 'E001', ParameterType::STRING);
        $stmt->execute();
        $affected = $conn->exec('DELETE FROM sessions WHERE id = 1');

        if ($affected !== 12) {
            throw new RuntimeException('Expected coerced int 12 from exec()');
        }

        $writer->flush();
        $lines = file($tracePath, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        if (!is_array($lines) || count($lines) !== 2) {
            throw new RuntimeException('Expected 2 DBAL 4 trace entries');
        }

        $decoded = json_decode($lines[0], true);
        if (($decoded['bindings'] ?? null) !== ['E001']) {
            throw new RuntimeException('Expected bound parameter E001 captured on DBAL 4 statement');
        }

        echo "OK: Symfony QueryAutopsy bridge DBAL 4 compatibility contract passed.\n";
    } finally {
        if (is_dir($tmpDir)) {
            $it = new \RecursiveIteratorIterator(
                new \RecursiveDirectoryIterator($tmpDir, \FilesystemIterator::SKIP_DOTS),
                \RecursiveIteratorIterator::CHILD_FIRST,
            );
            foreach ($it as $item) {
                $p = $item->getPathname();
                if ($item->isLink() || $item->isFile()) {
                    @unlink($p);
                } elseif ($item->isDir()) {
                    @rmdir($p);
                }
            }
            @rmdir($tmpDir);
        }
    }
}

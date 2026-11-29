<?php

declare(strict_types=1);

namespace Doctrine\DBAL\Driver {
    interface Result {}

    interface Statement
    {
        public function bindValue($param, $value, int $type = \Doctrine\DBAL\ParameterType::STRING): bool;
        public function execute($params = null): Result;
    }

    interface Connection
    {
        public function prepare(string $sql): Statement;
        public function query(string $sql): Result;
        public function exec(string $sql): int;
    }

    interface Middleware
    {
        public function wrap(\Doctrine\DBAL\Driver $driver): \Doctrine\DBAL\Driver;
    }
}

namespace Doctrine\DBAL {
    final class ParameterType
    {
        public const STRING = 2;
        public const INTEGER = 1;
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
        public function exec(string $sql): int { return $this->wrappedConnection->exec($sql); }
    }

    abstract class AbstractStatementMiddleware implements Statement
    {
        public function __construct(private Statement $wrappedStatement) {}
        public function bindValue($param, $value, int $type = ParameterType::STRING): bool
        {
            return $this->wrappedStatement->bindValue($param, $value, $type);
        }
        public function execute($params = null): Result { return $this->wrappedStatement->execute($params); }
    }
}

namespace Symfony\Component\EventDispatcher {
    interface EventSubscriberInterface
    {
        /** @return array<string, mixed> */
        public static function getSubscribedEvents(): array;
    }
}

namespace Symfony\Component\HttpKernel {
    final class KernelEvents
    {
        public const REQUEST = 'kernel.request';
        public const FINISH_REQUEST = 'kernel.finish_request';
        public const TERMINATE = 'kernel.terminate';
    }
}

namespace Symfony\Component\Console {
    final class ConsoleEvents
    {
        public const TERMINATE = 'console.terminate';
    }
}

namespace Symfony\Component\HttpFoundation {
    final class HeaderBag
    {
        /** @param array<string, string> $headers */
        public function __construct(private array $headers = []) {}
        public function get(string $key): ?string { return $this->headers[strtolower($key)] ?? null; }
    }

    final class Request
    {
        public HeaderBag $headers;
        /** @param array<string, string> $headers */
        public function __construct(array $headers = []) { $this->headers = new HeaderBag($headers); }
    }
}

namespace Symfony\Component\HttpKernel\Event {
    use Symfony\Component\HttpFoundation\Request;

    class RequestEvent
    {
        public function __construct(private Request $request, private bool $main = true) {}
        public function isMainRequest(): bool { return $this->main; }
        public function getRequest(): Request { return $this->request; }
    }

    class FinishRequestEvent
    {
        public function __construct(private bool $main = true) {}
        public function isMainRequest(): bool { return $this->main; }
    }

    class TerminateEvent {}
}

namespace Symfony\Component\Console\Event {
    class ConsoleTerminateEvent {}
}

namespace Symfony\Component\Console\Attribute {
    use Attribute;
    #[Attribute(Attribute::TARGET_CLASS)]
    final class AsCommand
    {
        public function __construct(public string $name, public string $description = '') {}
    }
}

namespace Symfony\Component\Console\Input {
    final class InputArgument { public const OPTIONAL = 2; }
    final class InputOption { public const VALUE_NONE = 1; public const VALUE_REQUIRED = 2; }

    interface InputInterface
    {
        public function getArgument(string $name): mixed;
        public function getOption(string $name): mixed;
    }

    final class ArrayInput implements InputInterface
    {
        /**
         * @param array<string, mixed> $args
         * @param array<string, mixed> $opts
         */
        public function __construct(private array $args = [], private array $opts = []) {}
        public function getArgument(string $name): mixed { return $this->args[$name] ?? null; }
        public function getOption(string $name): mixed { return $this->opts[$name] ?? null; }
    }
}

namespace Symfony\Component\Console\Output {
    interface OutputInterface
    {
        public function write(string $messages): void;
        public function writeln(string $messages): void;
    }

    interface ConsoleOutputInterface extends OutputInterface
    {
        public function getErrorOutput(): OutputInterface;
    }

    final class BufferedOutput implements ConsoleOutputInterface
    {
        public string $stdout = '';
        public string $stderr = '';

        public function write(string $messages): void { $this->stdout .= $messages; }
        public function writeln(string $messages): void { $this->stdout .= $messages . "\n"; }
        public function getErrorOutput(): OutputInterface
        {
            return new class ($this) implements OutputInterface {
                public function __construct(private BufferedOutput $parent) {}
                public function write(string $messages): void { $this->parent->stderr .= $messages; }
                public function writeln(string $messages): void { $this->parent->stderr .= $messages . "\n"; }
            };
        }
    }
}

namespace Symfony\Component\Console\Command {
    use Symfony\Component\Console\Input\InputInterface;
    use Symfony\Component\Console\Output\OutputInterface;

    abstract class Command
    {
        public const SUCCESS = 0;
        public const FAILURE = 1;

        public function __construct() { $this->configure(); }
        protected function configure(): void {}
        protected function addArgument(string $name, ?int $mode = null, string $description = '', mixed $default = null): static { return $this; }
        protected function addOption(string $name, ?string $shortcut = null, ?int $mode = null, string $description = '', mixed $default = null): static { return $this; }
        public function runCommand(InputInterface $input, OutputInterface $output): int { return $this->execute($input, $output); }
        abstract protected function execute(InputInterface $input, OutputInterface $output): int;
    }
}

namespace QueryAutopsy\Symfony\Tests {
    use DateTimeImmutable;
    use Doctrine\DBAL\Driver;
    use Doctrine\DBAL\Driver\Connection;
    use Doctrine\DBAL\Driver\Result;
    use Doctrine\DBAL\Driver\Statement;
    use QueryAutopsy\Symfony\Console\QueryAutopsyCommand;
    use QueryAutopsy\Symfony\Doctrine\QueryAutopsyMiddleware;
    use QueryAutopsy\Symfony\EnvironmentGuard;
    use QueryAutopsy\Symfony\EventSubscriber\TraceRequestSubscriber;
    use QueryAutopsy\Symfony\Trace\BindingSanitizer;
    use QueryAutopsy\Symfony\Trace\CallerLocator;
    use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
    use RuntimeException;
    use Symfony\Component\Console\Event\ConsoleTerminateEvent;
    use Symfony\Component\Console\Input\ArrayInput;
    use Symfony\Component\Console\Output\BufferedOutput;
    use Symfony\Component\HttpFoundation\Request;
    use Symfony\Component\HttpKernel\Event\FinishRequestEvent;
    use Symfony\Component\HttpKernel\Event\RequestEvent;
    use Symfony\Component\HttpKernel\Event\TerminateEvent;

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

    function assertTrue(bool $cond, string $msg): void
    {
        if (!$cond) {
            throw new RuntimeException("Assertion failed: {$msg}");
        }
    }

    function assertSame(mixed $expected, mixed $actual, string $msg): void
    {
        if ($expected !== $actual) {
            throw new RuntimeException(
                "Assertion failed ({$msg}): expected " . var_export($expected, true) . ', got ' . var_export($actual, true),
            );
        }
    }

    // 1. EnvironmentGuard (Symfony prod/dev/test safety locks)
    assertTrue(EnvironmentGuard::shouldEnable(null, false, 'dev'), 'dev enabled by default');
    assertTrue(EnvironmentGuard::shouldEnable(null, false, 'test'), 'test enabled by default');
    assertTrue(!EnvironmentGuard::shouldEnable(null, false, 'prod'), 'prod disabled by default');
    assertTrue(!EnvironmentGuard::shouldEnable(true, false, 'prod'), 'prod blocked even when enabled=true');
    assertTrue(!EnvironmentGuard::shouldEnable('true', false, 'production'), 'production blocked even when enabled="true"');
    assertTrue(!EnvironmentGuard::shouldEnable(null, true, 'prod'), 'prod with enabled=null still requires explicit enabled=true or allowed env');
    assertTrue(EnvironmentGuard::shouldEnable(true, true, 'prod'), 'prod allowed only with explicit enabled=true AND allowProduction=true');
    assertTrue(!EnvironmentGuard::shouldEnable('false', false, 'dev'), 'explicit false disables dev');

    // 2. Driver / platform mapping
    assertSame('mysql', JsonlTraceWriter::mapDriverToEngine('pdo_mysql'), 'pdo_mysql -> mysql');
    assertSame('postgresql', JsonlTraceWriter::mapDriverToEngine('pdo_pgsql'), 'pdo_pgsql -> postgresql');
    assertSame('sqlite', JsonlTraceWriter::mapDriverToEngine('pdo_sqlite'), 'pdo_sqlite -> sqlite');
    assertSame('mysql', JsonlTraceWriter::detectEngineFromDriver(new class {}, ['driver' => 'mysqli']), 'params driver mysqli');
    assertSame('postgresql', JsonlTraceWriter::detectEngineFromDriver('Doctrine\\DBAL\\Driver\\PDO\\PgSQL\\Driver'), 'PgSQL FQCN');

    // 3. BindingSanitizer
    $sanitizer = new BindingSanitizer();
    $scrubbed = $sanitizer->scrubSqlLiterals("SELECT * FROM users WHERE email = 'alice@example.com' AND note = 'O\\'Brien' AND id = :id", true);
    assertSame("SELECT * FROM users WHERE email = '[REDACTED]' AND note = '[REDACTED]' AND id = :id", $scrubbed, 'literal redaction preserves named params');
    assertSame([], $sanitizer->sanitizeBindings(['alice@example.com', 42], true), 'redact strips bindings');
    $kept = $sanitizer->sanitizeBindings([new DateTimeImmutable('2026-11-29T12:00:00Z'), 'val'], false);
    assertSame('2026-11-29T12:00:00+00:00', $kept[0], 'DateTime normalized when redact=false');

    // 4. DBAL 3 Middleware + RequestSubscriber end-to-end JSONL write + rotation
    $tmpDir = sys_get_temp_dir() . '/qa-symfony-test-' . bin2hex(random_bytes(6));
    @mkdir($tmpDir, 0750, true);
    $tracePath = $tmpDir . '/.query-autopsy/traces.jsonl';

    try {
        $writer = new JsonlTraceWriter(
            tracePath: $tracePath,
            redactBindings: true,
            maxTraceBytes: 4096,
            maxBufferEntries: 100,
            ignorePatterns: ['doctrine_migration_versions'],
            basePath: $tmpDir,
        );

        $dummyResult = new class implements Result {};
        $rawDriver = new class ($dummyResult) implements Driver {
            public function __construct(private Result $result) {}
            public function connect(array $params): Connection
            {
                return new class ($this->result) implements Connection {
                    public function __construct(private Result $result) {}
                    public function prepare(string $sql): Statement
                    {
                        return new class ($this->result) implements Statement {
                            public function __construct(private Result $result) {}
                            public function bindValue($param, $value, int $type = \Doctrine\DBAL\ParameterType::STRING): bool { return true; }
                            public function execute($params = null): Result { return $this->result; }
                        };
                    }
                    public function query(string $sql): Result { return $this->result; }
                    public function exec(string $sql): int { return 1; }
                };
            }
        };

        // In prod, middleware returns raw driver untouched
        $prodMiddleware = new QueryAutopsyMiddleware($writer, 'prod');
        assertSame($rawDriver, $prodMiddleware->wrap($rawDriver), 'prod middleware is strict no-op');

        // In dev, middleware records prepared execute(), query(), exec(), ignores migration table
        $devMiddleware = new QueryAutopsyMiddleware($writer, 'dev');
        $wrappedDriver = $devMiddleware->wrap($rawDriver);
        $conn = $wrappedDriver->connect(['driver' => 'pdo_mysql']);

        $subscriber = new TraceRequestSubscriber($writer);
        $subscriber->onKernelRequest(new RequestEvent(new Request(['x-request-id' => 'req-sf-001'])));

        $stmt = $conn->prepare("SELECT c0_.id FROM compta_preinscription c0_ WHERE c0_.etat = ? AND c0_.note = 'secret'");
        $stmt->bindValue(1, 'VALIDE');
        $stmt->execute();

        $conn->query('SELECT * FROM doctrine_migration_versions');
        $conn->exec("UPDATE inscription SET etat = 'OK' WHERE id = 7");

        // Subrequest must not clobber request context or flush prematurely
        $subscriber->onKernelRequest(new RequestEvent(new Request(['x-request-id' => 'subreq-999']), false));
        $subscriber->onFinishRequest(new FinishRequestEvent(false));
        assertSame(2, $writer->getBufferedCount(), 'buffered 2 entries (migration query ignored, subrequest did not flush)');

        $subscriber->onKernelTerminate(new TerminateEvent());
        assertSame(0, $writer->getBufferedCount(), 'flush clears buffer on kernel.terminate');
        assertTrue(is_file($tmpDir . '/.query-autopsy/.gitignore'), '.gitignore auto-created');

        $lines = file($tracePath, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        assertTrue(is_array($lines) && count($lines) === 2, '2 JSONL lines written');

        $first = json_decode($lines[0], true);
        assertSame('mysql', $first['engine'], 'engine recorded as mysql');
        assertSame('req-sf-001', $first['requestId'], 'main X-Request-Id preserved');
        assertSame([], $first['bindings'], 'bindings redacted');
        assertTrue(str_contains($first['sql'], "'[REDACTED]'"), 'SQL string literal scrubbed');
        assertTrue(is_numeric($first['durationMs']) && $first['durationMs'] >= 0, 'durationMs numeric');

        // Console terminate flushes independently
        $connPg = $wrappedDriver->connect(['driver' => 'pdo_pgsql']);
        $connPg->query('SELECT 1');
        $subscriber->onConsoleTerminate(new ConsoleTerminateEvent());
        $afterConsole = file($tracePath, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        assertTrue(is_array($afterConsole) && count($afterConsole) === 3, 'console query flushed');
        $third = json_decode($afterConsole[2], true);
        assertSame('postgresql', $third['engine'], 'postgres engine recorded');

        // 5. Symlink escape protection
        $symlinkTarget = $tmpDir . '/real.jsonl';
        file_put_contents($symlinkTarget, '');
        $symlinkPath = $tmpDir . '/symlink.jsonl';
        @symlink($symlinkTarget, $symlinkPath);
        $symWriter = new JsonlTraceWriter($symlinkPath);
        $symWriter->record('SELECT 1', [], 1.0, 'mysql');
        $caughtSym = false;
        try {
            $symWriter->flush();
        } catch (RuntimeException $e) {
            $caughtSym = str_contains($e->getMessage(), 'symlink');
        }
        assertTrue($caughtSym, 'refuses writing traces to symlink');

        // 6. QueryAutopsyCommand safe subprocess invocation & URI env isolation
        $cmd = new QueryAutopsyCommand($writer, $tmpDir);
        $captured = null;
        $cmd->setProcessRunner(function (array $argv, string $cwd, array $env, callable $stdout) use (&$captured): int {
            $captured = ['argv' => $argv, 'cwd' => $cwd, 'env' => $env];
            $stdout('{"ok":true}');
            return 0;
        });

        $input = new ArrayInput(
            ['action' => 'trace'],
            [
                'uri' => 'mysql://root:supersecret@127.0.0.1:3306/db_willy',
                'engine' => 'mysql',
                'threshold-n1' => '5',
                'slow-ms' => '150',
                'explain-top' => '3',
                'format' => 'json',
                'fail-on' => 'critical',
                'no-redact' => false,
            ],
        );
        $output = new BufferedOutput();
        $code = $cmd->runCommand($input, $output);
        assertSame(0, $code, 'command exit code 0');
        assertTrue(is_array($captured), 'process runner captured invocation');
        assertSame('mysql://root:supersecret@127.0.0.1:3306/db_willy', $captured['env']['QUERY_AUTOPSY_URI'] ?? null, 'DSN passed in env not argv');
        $joinedArgv = implode(' ', $captured['argv']);
        assertTrue(!str_contains($joinedArgv, 'supersecret'), 'secret password absent from argv');
        assertTrue(str_contains($joinedArgv, '--explain-top 3'), '--explain-top forwarded');
        assertTrue(str_contains($output->stdout, '{"ok":true}'), 'stdout forwarded');

        echo "OK: Symfony QueryAutopsy bridge PHP unit tests passed (DBAL 3 + Console + Guards).\n";
    } finally {
        $writer?->resetRequestContext();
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

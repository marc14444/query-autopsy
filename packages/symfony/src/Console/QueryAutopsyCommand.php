<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\Console;

use Closure;
use InvalidArgumentException;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\ConsoleOutputInterface;
use Symfony\Component\Console\Output\OutputInterface;

#[AsCommand(
    name: 'query:autopsy',
    description: 'Inspect captured .query-autopsy/traces.jsonl telemetry or PHP SQL queries via @query-autopsy/cli.',
)]
final class QueryAutopsyCommand extends Command
{
    private const ALLOWED_ACTIONS = ['trace', 'ci', 'check'];
    private const ALLOWED_FORMATS = ['markdown', 'json', 'sarif'];
    private const ALLOWED_FAIL_ON = ['none', 'info', 'warning', 'critical'];
    private const ALLOWED_ENGINES = ['postgresql', 'mysql', 'sqlite'];

    /**
     * @var (Closure(list<string>, string, array<string, string>, callable, callable): int)|null
     */
    private ?Closure $processRunner = null;

    public function __construct(
        private readonly JsonlTraceWriter $writer,
        private readonly ?string $projectDir = null,
    ) {
        parent::__construct();
    }

    /**
     * Overrides the subprocess runner (primarily for deterministic unit testing).
     *
     * @param (Closure(list<string>, string, array<string, string>, callable, callable): int)|null $runner
     */
    public function setProcessRunner(?Closure $runner): void
    {
        $this->processRunner = $runner;
    }

    protected function configure(): void
    {
        $this
            ->addArgument(
                'action',
                InputArgument::OPTIONAL,
                'Subcommand to run (trace, ci, check)',
                'trace',
            )
            ->addOption('file', null, InputOption::VALUE_REQUIRED, 'Trace JSONL file or PHP source file to inspect')
            ->addOption('dir', null, InputOption::VALUE_REQUIRED, 'Directory to scan in ci/check mode (defaults to src/)')
            ->addOption('uri', null, InputOption::VALUE_REQUIRED, 'Optional database DSN override')
            ->addOption('engine', null, InputOption::VALUE_REQUIRED, 'Explicit SQL engine override (postgresql, mysql, sqlite)')
            ->addOption('threshold-n1', null, InputOption::VALUE_REQUIRED, 'N+1 identical query burst threshold per requestId', '3')
            ->addOption('slow-ms', null, InputOption::VALUE_REQUIRED, 'Slow trace query threshold in ms', '200')
            ->addOption('explain-top', null, InputOption::VALUE_REQUIRED, 'Run read-only EXPLAIN on top N trace offenders (requires DSN)', '0')
            ->addOption('format', null, InputOption::VALUE_REQUIRED, 'Output format (markdown, json, sarif)', 'markdown')
            ->addOption('fail-on', null, InputOption::VALUE_REQUIRED, 'Exit non-zero threshold (none, info, warning, critical)', 'none')
            ->addOption('no-redact', null, InputOption::VALUE_NONE, 'Disable PII literal redaction (enabled by default)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        // Flush any buffered queries captured earlier in the console command lifecycle.
        $this->writer->flush();

        $errOutput = $output instanceof ConsoleOutputInterface ? $output->getErrorOutput() : $output;

        $action = strtolower(trim((string) $input->getArgument('action')));
        if (!in_array($action, self::ALLOWED_ACTIONS, true)) {
            $errOutput->writeln("<error>Invalid action \"{$action}\". Expected one of: trace, ci, check.</error>");
            return self::FAILURE;
        }

        $format = strtolower(trim((string) $input->getOption('format')));
        if (!in_array($format, self::ALLOWED_FORMATS, true)) {
            $errOutput->writeln("<error>Invalid --format \"{$format}\". Expected markdown, json, or sarif.</error>");
            return self::FAILURE;
        }

        $failOn = strtolower(trim((string) $input->getOption('fail-on')));
        if (!in_array($failOn, self::ALLOWED_FAIL_ON, true)) {
            $errOutput->writeln("<error>Invalid --fail-on \"{$failOn}\". Expected none, info, warning, or critical.</error>");
            return self::FAILURE;
        }

        $rawEngine = $input->getOption('engine');
        if (is_string($rawEngine) && trim($rawEngine) !== '') {
            $normalizedEngine = JsonlTraceWriter::mapDriverToEngine($rawEngine);
            if ($normalizedEngine === null || !in_array($normalizedEngine, self::ALLOWED_ENGINES, true)) {
                $errOutput->writeln("<error>Unsupported --engine \"{$rawEngine}\". Expected postgresql, mysql, or sqlite.</error>");
                return self::FAILURE;
            }
            $engine = $normalizedEngine;
        } else {
            $engine = null;
        }

        try {
            $basePath = $this->resolveBasePath();
            $fileOpt = $input->getOption('file');
            $dirOpt = $input->getOption('dir');
            $uriOpt = $input->getOption('uri');

            $spec = $this->buildCommandInvocation(
                action: $action,
                basePath: $basePath,
                defaultTracePath: $this->writer->getTracePath(),
                file: is_string($fileOpt) && trim($fileOpt) !== '' ? trim($fileOpt) : null,
                dir: is_string($dirOpt) && trim($dirOpt) !== '' ? trim($dirOpt) : null,
                uri: is_string($uriOpt) && trim($uriOpt) !== '' ? trim($uriOpt) : null,
                engine: $engine,
                thresholdN1: max(2, (int) $input->getOption('threshold-n1')),
                slowMs: max(1, (int) $input->getOption('slow-ms')),
                explainTop: max(0, min(25, (int) $input->getOption('explain-top'))),
                format: $format,
                failOn: $failOn,
                redact: $input->getOption('no-redact') !== true,
            );
        } catch (InvalidArgumentException $e) {
            $errOutput->writeln('<error>' . $e->getMessage() . '</error>');
            return self::FAILURE;
        }

        $exitCode = $this->runSubprocess($spec['argv'], $basePath, $spec['env'], $output, $errOutput);
        return $exitCode === 0 ? self::SUCCESS : self::FAILURE;
    }

    /**
     * Builds a safe argument vector (zero shell interpolation) and moves any --uri DSN
     * into `QUERY_AUTOPSY_URI` subprocess environment so passwords stay hidden from `ps`.
     *
     * @return array{argv: list<string>, env: array<string, string>}
     */
    public function buildCommandInvocation(
        string $action,
        string $basePath,
        string $defaultTracePath,
        ?string $file,
        ?string $dir,
        ?string $uri,
        ?string $engine,
        int $thresholdN1,
        int $slowMs,
        int $explainTop,
        string $format,
        string $failOn,
        bool $redact,
    ): array {
        if (!in_array($action, self::ALLOWED_ACTIONS, true)) {
            throw new InvalidArgumentException("Unsupported action: {$action}");
        }

        $argv = $this->resolveCliPrefix($basePath);
        $argv[] = $action;

        if ($action === 'trace') {
            $argv[] = '--file';
            $argv[] = $file ?? $defaultTracePath;
            $argv[] = '--threshold-n1';
            $argv[] = (string) max(2, $thresholdN1);
            $argv[] = '--slow-ms';
            $argv[] = (string) max(1, $slowMs);
            if ($explainTop > 0) {
                $argv[] = '--explain-top';
                $argv[] = (string) max(0, min(25, $explainTop));
            }
            if ($redact) {
                $argv[] = '--redact';
            }
        } else {
            if ($file !== null) {
                $argv[] = '--file';
                $argv[] = $file;
            } else {
                $argv[] = '--dir';
                $argv[] = $dir ?? $basePath . DIRECTORY_SEPARATOR . 'src';
            }
            if ($action === 'ci' && $redact) {
                $argv[] = '--redact';
            }
        }

        if ($engine !== null) {
            $argv[] = '--engine';
            $argv[] = $engine;
        }

        $argv[] = '--format';
        $argv[] = $format;

        if ($action !== 'check') {
            $argv[] = '--fail-on';
            $argv[] = $failOn;
        }

        $env = [];
        if ($uri !== null) {
            $env['QUERY_AUTOPSY_URI'] = $uri;
        }

        return [
            'argv' => $argv,
            'env' => $env,
        ];
    }

    /**
     * @return list<string>
     */
    private function resolveCliPrefix(string $basePath): array
    {
        $localBin = $basePath . DIRECTORY_SEPARATOR . 'node_modules' . DIRECTORY_SEPARATOR . '.bin' . DIRECTORY_SEPARATOR . 'query-autopsy';
        if (is_file($localBin) && is_executable($localBin)) {
            return [$localBin];
        }

        return ['npx', '--yes', '@query-autopsy/cli'];
    }

    private function resolveBasePath(): string
    {
        if ($this->projectDir !== null && trim($this->projectDir) !== '') {
            return rtrim($this->projectDir, '/\\');
        }

        return getcwd() ?: '.';
    }

    /**
     * @param list<string> $argv
     * @param array<string, string> $extraEnv
     */
    private function runSubprocess(
        array $argv,
        string $cwd,
        array $extraEnv,
        OutputInterface $output,
        OutputInterface $errOutput,
    ): int {
        $stdoutWriter = static function (string $chunk) use ($output): void {
            $output->write($chunk);
        };
        $stderrWriter = static function (string $chunk) use ($errOutput): void {
            $errOutput->write($chunk);
        };

        if ($this->processRunner !== null) {
            return (int) ($this->processRunner)($argv, $cwd, $extraEnv, $stdoutWriter, $stderrWriter);
        }

        $descriptors = [
            0 => ['pipe', 'r'],
            1 => ['pipe', 'w'],
            2 => ['pipe', 'w'],
        ];

        $env = array_merge($_ENV, $extraEnv);
        $process = @proc_open($argv, $descriptors, $pipes, $cwd, $env);
        if (!is_resource($process)) {
            $stderrWriter("Failed to execute @query-autopsy/cli process.\n");
            return self::FAILURE;
        }

        fclose($pipes[0]);
        $stdout = stream_get_contents($pipes[1]);
        $stderr = stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);

        if (is_string($stdout) && $stdout !== '') {
            $stdoutWriter($stdout);
        }
        if (is_string($stderr) && $stderr !== '') {
            $stderrWriter($stderr);
        }

        return proc_close($process);
    }
}

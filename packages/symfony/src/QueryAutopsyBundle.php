<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony;

use QueryAutopsy\Symfony\Console\QueryAutopsyCommand;
use QueryAutopsy\Symfony\Doctrine\QueryAutopsyMiddleware;
use QueryAutopsy\Symfony\EventSubscriber\TraceRequestSubscriber;
use QueryAutopsy\Symfony\Trace\BindingSanitizer;
use QueryAutopsy\Symfony\Trace\CallerLocator;
use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
use Symfony\Component\Config\Definition\Configurator\DefinitionConfigurator;
use Symfony\Component\DependencyInjection\ContainerBuilder;
use Symfony\Component\DependencyInjection\Loader\Configurator\ContainerConfigurator;
use Symfony\Component\DependencyInjection\Reference;
use Symfony\Component\HttpKernel\Bundle\AbstractBundle;

final class QueryAutopsyBundle extends AbstractBundle
{
    public function configure(DefinitionConfigurator $definition): void
    {
        $definition->rootNode()
            ->children()
                ->scalarNode('enabled')->defaultNull()->end()
                ->booleanNode('allow_production')->defaultFalse()->end()
                ->arrayNode('allowed_environments')
                    ->scalarPrototype()->end()
                    ->defaultValue(['dev', 'test', 'local', 'testing'])
                ->end()
                ->scalarNode('trace_path')->defaultNull()->end()
                ->scalarNode('redact_bindings')->defaultNull()->end()
                ->integerNode('max_trace_bytes')->min(4096)->defaultValue(5 * 1024 * 1024)->end()
                ->integerNode('max_buffer_entries')->min(1)->defaultValue(2000)->end()
                ->arrayNode('ignore_patterns')
                    ->scalarPrototype()->end()
                    ->defaultValue(['doctrine_migration_versions'])
                ->end()
            ->end();
    }

    /**
     * @param array<string, mixed> $config
     */
    public function loadExtension(
        array $config,
        ContainerConfigurator $container,
        ContainerBuilder $builder,
    ): void {
        $projectDir = $builder->hasParameter('kernel.project_dir')
            ? (string) $builder->getParameter('kernel.project_dir')
            : (getcwd() ?: '.');
        $environment = $builder->hasParameter('kernel.environment')
            ? (string) $builder->getParameter('kernel.environment')
            : 'dev';

        $envTracePath = $_ENV['QUERY_AUTOPSY_TRACE_PATH'] ?? $_SERVER['QUERY_AUTOPSY_TRACE_PATH'] ?? null;
        $rawTracePath = is_string($config['trace_path'] ?? null) && trim($config['trace_path']) !== ''
            ? $config['trace_path']
            : (is_string($envTracePath) ? $envTracePath : '');

        $configuredTracePath = trim($rawTracePath) !== ''
            ? trim($rawTracePath)
            : $projectDir . DIRECTORY_SEPARATOR . '.query-autopsy' . DIRECTORY_SEPARATOR . 'traces.jsonl';

        $redactSetting = $config['redact_bindings'] ?? $_ENV['QUERY_AUTOPSY_REDACT_BINDINGS'] ?? $_SERVER['QUERY_AUTOPSY_REDACT_BINDINGS'] ?? null;
        $redactBindings = $redactSetting === null || $redactSetting === ''
            ? true
            : (filter_var($redactSetting, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE) ?? true);

        /** @var list<string> $allowedEnvs */
        $allowedEnvs = is_array($config['allowed_environments'] ?? null)
            ? array_values(array_filter($config['allowed_environments'], 'is_string'))
            : ['dev', 'test', 'local', 'testing'];

        /** @var list<string> $ignorePatterns */
        $ignorePatterns = is_array($config['ignore_patterns'] ?? null)
            ? array_values(array_filter($config['ignore_patterns'], 'is_string'))
            : ['doctrine_migration_versions'];

        $services = $container->services();

        $services->set(BindingSanitizer::class);

        $services->set(CallerLocator::class)
            ->args([$projectDir]);

        $services->set(JsonlTraceWriter::class)
            ->args([
                $configuredTracePath,
                $redactBindings,
                (int) ($config['max_trace_bytes'] ?? 5 * 1024 * 1024),
                (int) ($config['max_buffer_entries'] ?? 2000),
                $ignorePatterns,
                $projectDir,
                new Reference(BindingSanitizer::class),
                new Reference(CallerLocator::class),
            ]);

        $services->set(QueryAutopsyCommand::class)
            ->args([
                new Reference(JsonlTraceWriter::class),
                $projectDir,
            ])
            ->tag('console.command');

        $allowProduction = (bool) ($config['allow_production'] ?? false);
        $enabledSetting = $config['enabled'] ?? null;

        if (!EnvironmentGuard::shouldEnable($enabledSetting, $allowProduction, $environment, $allowedEnvs)) {
            // Zero middleware or event subscriber overhead in production by default.
            return;
        }

        $services->set(QueryAutopsyMiddleware::class)
            ->args([
                new Reference(JsonlTraceWriter::class),
                $environment,
                $enabledSetting,
                $allowProduction,
                $allowedEnvs,
            ])
            ->tag('doctrine.middleware');

        $services->set(TraceRequestSubscriber::class)
            ->args([new Reference(JsonlTraceWriter::class)])
            ->tag('kernel.event_subscriber');
    }
}

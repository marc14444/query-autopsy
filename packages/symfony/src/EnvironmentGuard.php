<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony;

final class EnvironmentGuard
{
    /**
     * Determines whether Doctrine DBAL tracing hooks may attach.
     * Refuses attachment in `prod` / `production` by default even if enabled=true.
     *
     * @param list<string> $allowedEnvironments
     */
    public static function shouldEnable(
        mixed $enabledSetting,
        bool $allowProduction,
        string $currentEnvironment,
        array $allowedEnvironments = ['dev', 'test', 'local', 'testing'],
    ): bool {
        $env = strtolower(trim($currentEnvironment));
        if (($env === 'prod' || $env === 'production') && !$allowProduction) {
            return false;
        }

        if ($enabledSetting !== null && $enabledSetting !== '') {
            if (is_bool($enabledSetting)) {
                return $enabledSetting;
            }

            if (is_string($enabledSetting)) {
                $parsed = filter_var($enabledSetting, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE);
                if ($parsed !== null) {
                    return $parsed;
                }
            }
        }

        $normalizedAllowed = array_map(
            static fn (string $allowed): string => strtolower(trim($allowed)),
            $allowedEnvironments,
        );

        return in_array($env, $normalizedAllowed, true);
    }
}

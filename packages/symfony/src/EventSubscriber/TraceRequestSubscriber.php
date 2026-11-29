<?php

declare(strict_types=1);

namespace QueryAutopsy\Symfony\EventSubscriber;

use QueryAutopsy\Symfony\Trace\JsonlTraceWriter;
use Symfony\Component\Console\ConsoleEvents;
use Symfony\Component\Console\Event\ConsoleTerminateEvent;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;
use Symfony\Component\HttpKernel\Event\FinishRequestEvent;
use Symfony\Component\HttpKernel\Event\RequestEvent;
use Symfony\Component\HttpKernel\Event\TerminateEvent;
use Symfony\Component\HttpKernel\KernelEvents;

final class TraceRequestSubscriber implements EventSubscriberInterface
{
    public function __construct(
        private readonly JsonlTraceWriter $writer,
    ) {
    }

    public static function getSubscribedEvents(): array
    {
        return [
            KernelEvents::REQUEST => ['onKernelRequest', 512],
            KernelEvents::FINISH_REQUEST => ['onFinishRequest', -512],
            KernelEvents::TERMINATE => ['onKernelTerminate', -512],
            ConsoleEvents::TERMINATE => ['onConsoleTerminate', -512],
        ];
    }

    public function onKernelRequest(RequestEvent $event): void
    {
        if (!$event->isMainRequest()) {
            return;
        }

        $requestId = $event->getRequest()->headers->get('X-Request-Id');
        $this->writer->resetRequestContext();
        if (is_string($requestId) && $requestId !== '') {
            $this->writer->setRequestId($requestId);
        }
    }

    public function onFinishRequest(FinishRequestEvent $event): void
    {
        if (!$event->isMainRequest()) {
            return;
        }

        $this->writer->flush();
    }

    public function onKernelTerminate(TerminateEvent $event): void
    {
        $this->writer->flush();
        $this->writer->resetRequestContext();
    }

    public function onConsoleTerminate(ConsoleTerminateEvent $event): void
    {
        $this->writer->flush();
        $this->writer->resetRequestContext();
    }
}

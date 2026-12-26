<?php

declare(strict_types=1);

namespace Agentator\Server\Workflow;

final class WorkflowInvalidException extends \InvalidArgumentException
{
    /** @param list<array{path: string, code: string, message: string}> $errors */
    public function __construct(private array $errors, string $message = 'invalid_workflow')
    {
        parent::__construct($message);
    }

    /** @return list<array{path: string, code: string, message: string}> */
    public function errors(): array
    {
        return $this->errors;
    }
}

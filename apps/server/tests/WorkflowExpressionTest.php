<?php

declare(strict_types=1);

use Agentator\Server\Workflow\WorkflowExpression;
use Agentator\Server\Workflow\WorkflowTemplate;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

if (!isset($failures)) {
    $failures = 0;
}

if (!function_exists('expect')) {
    function expect(bool $condition, string $message): void
    {
        global $failures;
        if ($condition) {
            echo "PASS {$message}\n";
            return;
        }
        $failures++;
        echo "FAIL {$message}\n";
    }
}

$scope = [
    'n' => 4,
    'zero' => 0,
    'flag' => true,
    'name' => 'step',
    'items' => ['a', 'b', 'c', 'd', 'e'],
    'userPrompt' => 'keep {{userPrompt}}',
];

expect(WorkflowExpression::evaluate(['op' => 'eq', 'left' => ['literal' => 4], 'right' => ['literal' => 4.0]], $scope) === true, 'eq compares numbers without identity coercion');
expect(WorkflowExpression::evaluate(['op' => 'ne', 'left' => ['var' => 'n'], 'right' => ['literal' => 5]], $scope) === true, 'ne compares unequal numbers');
expect(WorkflowExpression::evaluate(['op' => 'gt', 'left' => ['var' => 'n'], 'right' => ['literal' => 3]], $scope) === true, 'gt compares numbers');
expect(WorkflowExpression::evaluate(['op' => 'gte', 'left' => ['var' => 'n'], 'right' => ['literal' => 4]], $scope) === true, 'gte compares numbers');
expect(WorkflowExpression::evaluate(['op' => 'lt', 'left' => ['var' => 'n'], 'right' => ['literal' => 5]], $scope) === true, 'lt compares numbers');
expect(WorkflowExpression::evaluate(['op' => 'lte', 'left' => ['var' => 'n'], 'right' => ['literal' => 4]], $scope) === true, 'lte compares numbers');
expect(WorkflowExpression::evaluate(['op' => 'and', 'args' => [['literal' => true], ['var' => 'flag']]], $scope) === true, 'and requires booleans');
expect(WorkflowExpression::evaluate(['op' => 'or', 'args' => [['literal' => false], ['var' => 'flag']]], $scope) === true, 'or requires booleans');
expect(WorkflowExpression::evaluate(['op' => 'not', 'arg' => ['literal' => false]], $scope) === true, 'not inverts a boolean');
expect(WorkflowExpression::evaluate(['op' => 'mod', 'left' => ['var' => 'n'], 'right' => ['literal' => 4]], $scope) === 0, 'modulo returns an integer remainder');
expect(WorkflowExpression::evaluate(['op' => 'add', 'left' => ['literal' => 2], 'right' => ['literal' => 3]], $scope) === 5, 'add returns an integer when exact');
expect(WorkflowExpression::evaluate(['op' => 'length', 'value' => ['var' => 'items']], $scope) === 5, 'length counts array items');
expect(WorkflowExpression::evaluate(['op' => 'slice', 'array' => ['var' => 'items'], 'start' => ['literal' => 1], 'end' => ['literal' => 3]], $scope) === ['b', 'c'], 'slice uses explicit bounds');
expect(WorkflowExpression::evaluate(['op' => 'lastN', 'array' => ['var' => 'items'], 'n' => ['literal' => 2]], $scope) === ['d', 'e'], 'lastN returns the trailing items');
expect(WorkflowExpression::evaluate(['op' => 'present', 'value' => ['var' => 'name']], $scope) === true, 'present detects a non-empty value');

$unknown = false;
try {
    WorkflowExpression::evaluate(['var' => 'missing'], $scope);
} catch (InvalidArgumentException $error) {
    $unknown = $error->getMessage() === 'unknown_variable';
}
expect($unknown, 'unknown variables are rejected');

$invalidType = false;
try {
    WorkflowExpression::evaluate(['op' => 'and', 'args' => [['literal' => 1], ['literal' => true]]], $scope);
} catch (InvalidArgumentException $error) {
    $invalidType = $error->getMessage() === 'invalid_expression';
}
expect($invalidType, 'invalid boolean types are rejected');

$modZero = false;
try {
    WorkflowExpression::evaluate(['op' => 'mod', 'left' => ['var' => 'n'], 'right' => ['var' => 'zero']], $scope);
} catch (InvalidArgumentException $error) {
    $modZero = $error->getMessage() === 'division_by_zero';
}
expect($modZero, 'modulo zero is rejected');

$sliceBounds = false;
try {
    WorkflowExpression::evaluate(['op' => 'slice', 'array' => ['var' => 'items'], 'start' => ['literal' => 4], 'end' => ['literal' => 9]], $scope);
} catch (InvalidArgumentException $error) {
    $sliceBounds = $error->getMessage() === 'slice_bounds';
}
expect($sliceBounds, 'slice bounds errors are explicit');

$lastNBounds = false;
try {
    WorkflowExpression::evaluate(['op' => 'lastN', 'array' => ['var' => 'items'], 'n' => ['literal' => 9]], $scope);
} catch (InvalidArgumentException $error) {
    $lastNBounds = $error->getMessage() === 'slice_bounds';
}
expect($lastNBounds, 'lastN bounds errors are explicit');

expect(
    WorkflowTemplate::resolve('Prompt {{userPrompt}}', $scope) === 'Prompt keep {{userPrompt}}',
    'user text containing braces is not interpolated again'
);
$scope['empty'] = null;
expect(WorkflowTemplate::resolve('Value {{empty}}', $scope) === 'Value null', 'null interpolates as the JSON token');
expect(
    WorkflowExpression::evaluate(['op' => 'slice', 'array' => ['var' => 'items'], 'start' => ['literal' => 0], 'end' => ['literal' => 4]], $scope) === ['a', 'b', 'c', 'd'],
    'slice of the first four items uses 0-based start and exclusive end'
);

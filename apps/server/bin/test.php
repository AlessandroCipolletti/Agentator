<?php

declare(strict_types=1);

define('AGENTATOR_TEST_CONTINUE', true);
require_once dirname(__DIR__) . '/tests/bootstrap.php';
require dirname(__DIR__) . '/tests/FoundationTest.php';
require dirname(__DIR__) . '/tests/AuthTest.php';
require dirname(__DIR__) . '/tests/QueueTest.php';
require dirname(__DIR__) . '/tests/ProjectTest.php';
require dirname(__DIR__) . '/tests/TurnTest.php';
require dirname(__DIR__) . '/tests/CapabilityTest.php';
require dirname(__DIR__) . '/tests/InteractionTest.php';
require dirname(__DIR__) . '/tests/GitTest.php';
require dirname(__DIR__) . '/tests/WorkflowTest.php';
require dirname(__DIR__) . '/tests/WorkflowRunTest.php';
require dirname(__DIR__) . '/tests/WorkflowDispatchTest.php';
require dirname(__DIR__) . '/tests/WorkflowDiscoverTest.php';
require dirname(__DIR__) . '/tests/WorkflowExpressionTest.php';
require dirname(__DIR__) . '/tests/WorkflowLoopTest.php';
require dirname(__DIR__) . '/tests/RecoveryTest.php';
require dirname(__DIR__) . '/tests/WaitingTest.php';
require dirname(__DIR__) . '/tests/AcceptanceTest.php';
require dirname(__DIR__) . '/tests/CredentialTest.php';
require dirname(__DIR__) . '/tests/FailoverTest.php';
require dirname(__DIR__) . '/tests/PushTest.php';
require dirname(__DIR__) . '/tests/AttachmentTest.php';
require dirname(__DIR__) . '/tests/SecurityAuditTest.php';
require dirname(__DIR__) . '/tests/ReliabilityTest.php';
exit($failures === 0 ? 0 : 1);

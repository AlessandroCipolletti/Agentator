<?php

declare(strict_types=1);

namespace Agentator\Server\Push;

use Minishlink\WebPush\Subscription;
use Minishlink\WebPush\WebPush;

final class WebPushTransport implements PushTransport
{
    public function __construct(
        private string $publicKey,
        private string $privateKey,
        private string $subject = 'mailto:agentator@localhost',
    ) {
    }

    public function send(string $endpoint, string $p256dh, string $auth, string $payload): array
    {
        $webPush = new WebPush([
            'VAPID' => [
                'subject' => $this->subject,
                'publicKey' => $this->publicKey,
                'privateKey' => $this->privateKey,
            ],
        ]);
        $webPush->setReuseVAPIDHeaders(true);
        $report = $webPush->sendOneNotification(
            Subscription::create([
                'endpoint' => $endpoint,
                'publicKey' => $p256dh,
                'authToken' => $auth,
            ]),
            $payload,
        );
        $status = $report->getResponse()?->getStatusCode() ?? 0;
        $expired = $report->isSubscriptionExpired();
        $ok = $report->isSuccess();
        $retryable = !$ok && !$expired && ($status === 0 || $status === 429 || $status >= 500);
        return [
            'status' => $status,
            'ok' => $ok,
            'expired' => $expired,
            'retryable' => $retryable,
            'result' => $ok ? 'provider_accepted' : ($expired ? 'subscription_expired' : 'provider_rejected'),
        ];
    }
}

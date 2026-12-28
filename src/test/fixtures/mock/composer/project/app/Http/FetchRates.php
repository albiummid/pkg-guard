<?php

namespace App\Http;

use GuzzleHttp\Client;
use Illuminate\Support\Facades\Cache;

class FetchRates
{
    public function __invoke(Client $client): string
    {
        return Cache::remember('rates', 3600, fn () => (string) $client->get('https://example.com/rates')->getBody());
    }
}

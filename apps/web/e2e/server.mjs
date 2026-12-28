import { startServer } from '../../server/dist/index.js';

// Replace only the external HTTPS response. Exercise the real metadata checks.
startServer(async (url) => {
  if (url.href !== 'https://assistant.example/client.json') throw new Error('Unexpected client');
  return {
    maxAge: 0,
    body: {
      client_id: url.href,
      client_name: 'Test assistant',
      redirect_uris: ['http://127.0.0.1:51345/return'],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
    },
  };
});

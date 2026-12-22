import { serve } from '@hono/node-server';
import { createApp } from './http/app.ts';
import { providerMode, authMode, fixedNow } from './db/config.ts';

const port = Number(process.env.PORT ?? 3007);
serve({ fetch: createApp().fetch, port, hostname: process.env.HOST ?? '127.0.0.1' }, () => {
  console.log(`Idea Bank on http://127.0.0.1:${port}  provider=${providerMode()} auth=${authMode()} clock=${fixedNow()?.toISOString() ?? 'real'}`);
});

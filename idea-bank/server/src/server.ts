import { serve } from '@hono/node-server';
import { createApp } from './http/app.ts';
import { providerMode, authMode, fixedNow } from './db/config.ts';
import './service/intake.ts';   // registers job handlers

// Queued jobs run in this process right after the request that queued them (JOBS_INLINE=0 to
// leave them for `npm run worker`). Nothing runs on a timer.
process.env.IB_SERVER = '1';
const port = Number(process.env.PORT ?? 3007);
serve({ fetch: createApp().fetch, port, hostname: process.env.HOST ?? '127.0.0.1' }, () => {
  console.log(`Idea Bank on http://127.0.0.1:${port}  provider=${providerMode()} auth=${authMode()} clock=${fixedNow()?.toISOString() ?? 'real'}`);
});

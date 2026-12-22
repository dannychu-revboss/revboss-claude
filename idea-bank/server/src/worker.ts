// Job worker. `npm run worker` processes everything that is due and exits; `--watch` keeps
// polling until stopped (start it yourself; nothing starts it on a schedule).
import { drain } from './service/jobs.ts';
import { closePool } from './db/pool.ts';
import './service/intake.ts';

const watch = process.argv.includes('--watch');
do {
  const done = await drain();
  for (const j of done) console.log(`job ${j.id} ${j.status}`);
  if (watch) await new Promise((r) => setTimeout(r, 2000));
} while (watch);
await closePool();

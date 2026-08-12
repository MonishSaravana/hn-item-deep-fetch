import { Actor } from 'apify';
import { deepFetchItems } from './src/hn-deep-fetch.ts';

let actorInitialized = false;

try {
  await Actor.init();
  actorInitialized = true;

  const rawInput = await Actor.getInput();
  const result = await deepFetchItems(rawInput);

  for (const row of result.rows) await Actor.pushData(row);

  const completionMessage = `Stored ${result.rows.length} rows (${result.okCount} ok, ${result.unavailableCount} unavailable).`;
  console.log(completionMessage);
  await Actor.exit({ statusMessage: completionMessage, exitCode: 0 });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const statusMessage = `HN item deep fetch failed: ${message}`;
  console.error(statusMessage);
  process.exitCode = 1;
  if (actorInitialized) {
    await Actor.fail({ statusMessage, exitCode: 1 });
  }
}

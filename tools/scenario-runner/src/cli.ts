import 'dotenv/config';
import { Api } from './harness.js';
import { allScenarios, getScenario, type ScenarioContext } from './scenarios.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const scenarioArg = arg('scenario') ?? 'all';
const seed = Number(arg('seed') ?? 42);
const scale = Number(arg('scale') ?? 2000);
const full = process.argv.includes('--full');
const baseUrl = arg('base-url') ?? process.env.BASE_URL ?? 'http://localhost:3000';

async function main(): Promise<void> {
  if (process.argv.includes('--list')) {
    for (const scenario of allScenarios()) {
      console.log(`${scenario.id}\t${scenario.name}`);
    }
    return;
  }

  const selected =
    scenarioArg === 'all'
      ? allScenarios()
      : [getScenario(Number(scenarioArg))].filter((value): value is NonNullable<typeof value> => Boolean(value));
  if (selected.length === 0) {
    console.error(`Unknown scenario ${scenarioArg}`);
    process.exit(2);
  }

  const api = new Api(baseUrl);
  await api.adminLogin();
  console.log(`ParikshaHub scenario runner · seed=${seed} scale=${scale}${full ? ' full' : ''} · ${baseUrl}`);

  const results: Array<{ id: number; name: string; passed: boolean; ms: number; evidence?: string; error?: string }> = [];
  for (const scenario of selected) {
    const context: ScenarioContext = { api, seed, scale, full };
    const started = Date.now();
    process.stdout.write(`\n[${scenario.id}] ${scenario.name}\n`);
    try {
      const evidence = await scenario.run(context);
      const ms = Date.now() - started;
      results.push({ id: scenario.id, name: scenario.name, passed: true, ms, evidence });
      console.log(`  PASS (${(ms / 1000).toFixed(1)}s) — ${evidence}`);
    } catch (error) {
      const ms = Date.now() - started;
      const message = error instanceof Error ? error.message : String(error);
      results.push({ id: scenario.id, name: scenario.name, passed: false, ms, error: message });
      console.log(`  FAIL (${(ms / 1000).toFixed(1)}s) — ${message}`);
    }
  }

  const passed = results.filter((result) => result.passed).length;
  console.log(`\n${passed}/${results.length} scenarios passed`);
  console.log(JSON.stringify({ seed, scale, full, results }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

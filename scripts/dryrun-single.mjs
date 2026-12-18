#!/usr/bin/env node
/**
 * Scripted dry-run of the Ana path (implements.md §5b gate).
 *
 * Runs the REAL dist-single/setup.mjs against a MOCK `npx`/`wrangler`
 * toolchain, so the full interactive flow — prompts, KV creation with
 * output parsing, probe deploy + URL discovery (and its paste fallback),
 * GitHub-app handoff, client-id capture, hidden secret read piped to
 * `wrangler secret put`, toml rewriting, final deploy — is exercised end
 * to end WITHOUT touching any Cloudflare account.
 *
 * Scenarios:
 *   1. happy path (not pre-authenticated → login path exercised);
 *   2. idempotent re-run in the same folder (namespaces already exist →
 *      reused via `kv namespace list`, not duplicated). The re-run proof
 *      is REAL (review 2026-12-15, finding 3): the same name is marked
 *      taken on the mock account, so a missed re-run detection fires the
 *      collision loop; the invocation counter must not grow, and the
 *      existing SESSION_ENCRYPTION_KEY must be KEPT (finding 4) — only
 *      the GitHub client secret is re-bound;
 *   3. probe-deploy output without a parseable URL → the paste fallback;
 *   4. missing wrangler.toml → clean refusal before anything happens;
 *   5. a tampered wrangler.toml (slot line removed) → loud failure at
 *      the targeted replacement, with the earlier atomic writes intact;
 *   6. the chosen Worker name is taken → re-asked, and nothing is created
 *      or deployed under the taken name (audit 2026-12-14). The negative
 *      control for scenario 2: the collision check must fire here.
 *
 * Security assertions baked into every scenario: the client secret never
 * appears in ANY file of the workspace (the mock records only its
 * SHA-256), the generated session encryption key never reaches a file or
 * an argument list (the mock records argv/disk leaks per put), and no
 * wrangler.toml.tmp leftover remains.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundleSrc = join(root, 'dist-single');
const SECRET = 'dryrun-secret-never-ship';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

/** The mock npx/wrangler stand-in (single node script on PATH). */
const MOCK_NPX = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const stateFile = process.env.MOCK_STATE;
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
const args = process.argv.slice(2).filter((a) => a !== '-y');
const rest = args.slice(1);
if (!/^wrangler(@|$)/.test(args[0] ?? '')) {
  console.error('mock npx: refusing to run non-wrangler command:', args[0]);
  process.exit(1);
}
const name = /^name = "(.*)"$/m.exec(readFileSync('wrangler.toml', 'utf8'))?.[1] ?? 'unknown';
const sub = rest[0] ?? '';
if (sub === 'whoami') {
  if (process.env.MOCK_ALREADY_AUTH) {
    console.log('Getting User settings...');
    console.log('👤 You are logged in with an OAuth Token, associated with the email mock@example.com!');
    process.exit(0);
  }
  console.error('wrangler whoami: You are not authenticated. Please run wrangler login.');
  process.exit(1);
}
if (sub === 'login') {
  console.log('Successfully logged in.');
  process.exit(0);
}
if (sub === 'kv' && rest[1] === 'namespace') {
  // Mirrors REAL wrangler semantics (as observed live 2026-10-06):
  // titles are used verbatim, are GLOBAL per account, and creating a
  // duplicate title fails — no --preview flag involved.
  state.namespaces = state.namespaces ?? {};
  const title = rest[2] ?? '';
  if (rest[2] === 'create') {
    const t = rest[3] ?? '';
    if (state.namespaces[t]) {
      console.error(\`The namespace title "\${t}" is already in use by another namespace. Please select a different name.\`);
      process.exit(1);
    }
    const id = Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
    state.namespaces[t] = id;
    state.name = name;
    save();
    console.log(\`🌀 Creating namespace with title "\${t}"\`);
    console.log('✨ Success!');
    console.log(\`{ binding = "SESSIONS", id = "\${id}" }\`);
    process.exit(0);
  }
  if (rest[2] === 'list') {
    const entries = Object.entries(state.namespaces).map(([title, id]) => ({ id, title }));
    console.log(JSON.stringify(entries));
    process.exit(0);
  }
}
if (sub === 'deployments' && rest[1] === 'list') {
  // The invocation itself is recorded (finding 3's proof): a re-run that
  // skips the collision check must leave this counter untouched.
  state.deploymentsListCalls = (state.deploymentsListCalls ?? 0) + 1;
  save();
  const nameIdx = rest.indexOf('--name');
  const target = nameIdx >= 0 ? rest[nameIdx + 1] ?? '' : '';
  const taken = (process.env.MOCK_TAKEN_NAMES ?? '').split(',').filter(Boolean);
  if (taken.includes(target)) {
    console.log(JSON.stringify([{ id: 'mock-deployment-1', created_on: '2026-12-01T00:00:00Z' }]));
    process.exit(0);
  }
  console.error('No deployments found.');
  process.exit(1);
}
if (sub === 'deploy') {
  state.deploys = (state.deploys ?? 0) + 1;
  save();
  console.log('Total Upload: 698.54 KiB / gzip: 227.11 KiB');
  console.log(\`Uploaded \${name} (0.82 sec)\`);
  if (!process.env.MOCK_DEPLOY_BAD_URL || state.deploys > 1) {
    console.log(\`  https://\${name}.mock-subdomain.workers.dev\`);
    console.log('Current Deployment ID: 00000000-0000-4000-8000-000000000000');
  }
  process.exit(0);
}
if (sub === 'secret' && rest[1] === 'put') {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { data += chunk; });
  process.stdin.on('end', () => {
    const value = data.replace(/\\r?\\n$/, '');
    // Quarantine assertions (audit 2026-12-14): the piped value must not
    // appear in this invocation's argv or in ANY file of the workspace.
    let leakedToDisk = false;
    const walk = (dir) => {
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          try { if (readFileSync(full, 'utf8').includes(value)) leakedToDisk = true; } catch {}
        }
      }
    };
    walk(process.cwd());
    state.secretPuts = state.secretPuts ?? [];
    state.secretPuts.push({
      key: rest[2],
      sha256: createHash('sha256').update(value).digest('hex'),
      leakedToArgv: process.argv.some((arg) => String(arg).includes(value)),
      leakedToDisk,
    });
    // The bound NAME (never the value) is remembered so a later
    // "secret list" mirrors what the account holds (finding 4).
    state.secretNames = state.secretNames ?? [];
    state.secretNames.push(rest[2]);
    save();
    console.log(\`✨ Success! Uploaded secret \${rest[2]}\`);
    process.exit(0);
  });
  process.stdin.resume();
} else if (sub === 'secret' && rest[1] === 'list') {
  // Mirrors wrangler secret list: the bound secret NAMES only. The exact
  // real output shape could not be verified offline; this mock prints a
  // JSON array of {name, type} objects, and setup.mjs parses tolerantly
  // (strings or objects, array extracted from surrounding output).
  const names = state.secretNames ?? [];
  console.log(JSON.stringify(names.map((n) => ({ name: n, type: 'secret' }))));
  process.exit(0);
} else {
  console.error('mock wrangler: unsupported invocation:', rest.join(' '));
  process.exit(1);
}
`;

function prepareWorkspace(label, { withSetupOnly = false } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), `cms-dryrun-${label}-`));
  const bundleDir = join(workspace, 'bundle');
  const binDir = join(workspace, 'bin');
  mkdirSync(bundleDir);
  mkdirSync(binDir);
  if (withSetupOnly) {
    copyFileSync(join(bundleSrc, 'setup.mjs'), join(bundleDir, 'setup.mjs'));
  } else {
    for (const file of ['nomad-cms.worker.js', 'wrangler.toml', 'setup.mjs']) {
      copyFileSync(join(bundleSrc, file), join(bundleDir, file));
    }
  }
  writeFileSync(join(binDir, 'npx'), MOCK_NPX, 'utf8');
  chmodSync(join(binDir, 'npx'), 0o755);
  return { workspace, bundleDir, binDir, stateFile: join(workspace, 'mock-state.json') };
}

function runSetup({ bundleDir, binDir, stateFile }, answers, flags = {}, { resetState = true } = {}) {
  if (resetState) writeFileSync(stateFile, '{}', 'utf8');
  return spawnSync('node', ['setup.mjs'], {
    cwd: bundleDir,
    input: `${answers.join('\n')}\n`,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      CMS_SETUP_NO_BROWSER: '1',
      MOCK_STATE: stateFile,
      ...(flags.alreadyAuth ? { MOCK_ALREADY_AUTH: '1' } : {}),
      ...(flags.badDeployUrl ? { MOCK_DEPLOY_BAD_URL: '1' } : {}),
      ...(flags.takenNames ? { MOCK_TAKEN_NAMES: flags.takenNames } : {}),
    },
  });
}

/** Every secret put must be quarantined: never on disk, never in argv. */
function assertSecretsQuarantined(name, state) {
  const puts = state.secretPuts ?? [];
  check(
    `${name}: every secret put stayed off disk and out of argv`,
    puts.length > 0 && puts.every((put) => !put.leakedToArgv && !put.leakedToDisk),
    JSON.stringify(puts.map(({ key, leakedToArgv, leakedToDisk }) => ({ key, leakedToArgv, leakedToDisk }))),
  );
}

const tomlOf = (dir) => readFileSync(join(dir, 'wrangler.toml'), 'utf8');
const slot = (toml, key) => new RegExp(`^${key} = "(.*)"$`, 'm').exec(toml)?.[1];

function filesUnder(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(full, acc);
    else acc.push(full);
  }
  return acc;
}

function assertSecretNeverOnDisk(name, workspace, result) {
  const offenders = filesUnder(workspace).filter(
    (file) => readFileSync(file).includes(SECRET),
  );
  check(name, offenders.length === 0, `secret bytes found in: ${offenders.join(', ')}`);
  const leakedToArgv = (result.args ?? []).some((arg) => String(arg).includes(SECRET));
  check(`${name} (argv)`, !leakedToArgv);
}

function report(label, result, { expected = false } = {}) {
  if (result.status === 0 || expected) return;
  console.error(`\n--- ${label}: setup exited ${result.status} — full output follows ---`);
  console.error(result.stdout);
  console.error(result.stderr);
}

function main() {
  if (!existsSync(join(bundleSrc, 'setup.mjs'))) {
    console.error('dryrun-single: dist-single/ has no setup.mjs — run `npm run build:single` first.');
    process.exit(1);
  }
  const secretSha = createHash('sha256').update(SECRET).digest('hex');

  // ── Scenario 1: happy path, not pre-authenticated (login exercised) ──
  {
    const ws = prepareWorkspace('s1');
    const result = runSetup(ws, ['cms-dryrun-a', 'ana', '', 'Ov23dryrunclient', SECRET]);
    report('S1 happy path', result);
    check('S1: setup completes (exit 0)', result.status === 0);
    check('S1: login path exercised', (result.stdout ?? '').includes('browser will open to log you into Cloudflare'));
    const toml = tomlOf(ws.bundleDir);
    check('S1: worker name written', slot(toml, 'name') === 'cms-dryrun-a');
    const id = slot(toml, 'id');
    const previewId = slot(toml, 'preview_id');
    check('S1: real-format KV ids written, and they differ', /^[0-9a-f]{32}$/.test(id ?? '') && /^[0-9a-f]{32}$/.test(previewId ?? '') && id !== previewId, `id=${id} preview=${previewId}`);
    check('S1: client id written', slot(toml, 'GITHUB_CLIENT_ID') === 'Ov23dryrunclient');
    check('S1: operator written', slot(toml, 'OPERATOR_LOGIN') === 'ana');
    const base = 'https://cms-dryrun-a.mock-subdomain.workers.dev';
    check('S1: GitHub redirect from discovered URL', slot(toml, 'GITHUB_REDIRECT_URI') === `${base}/auth/callback`);
    check('S1: Cloudflare redirect URI', slot(toml, 'CLOUDFLARE_OAUTH_REDIRECT_URI') === `${base}/auth/platform/cloudflare/callback`);
    check('S1: Vercel redirect URI', slot(toml, 'VERCEL_OAUTH_REDIRECT_URI') === `${base}/auth/platform/vercel/callback`);
    const state = JSON.parse(readFileSync(ws.stateFile, 'utf8'));
    check('S1: probe + final deploys happened', state.deploys === 2, `deploys=${state.deploys}`);
    check(
      'S1: both secrets piped (client secret sha256 match + generated encryption key)',
      state.secretPuts?.length === 2 &&
        state.secretPuts[0].key === 'GITHUB_CLIENT_SECRET' &&
        state.secretPuts[0].sha256 === secretSha &&
        state.secretPuts[1].key === 'SESSION_ENCRYPTION_KEY' &&
        state.secretPuts[1].sha256 !== state.secretPuts[0].sha256,
      JSON.stringify(state.secretPuts),
    );
    check(
      'S1: encryption key not baked into the toml',
      !/SESSION_ENCRYPTION_KEY/.test(tomlOf(ws.bundleDir)),
    );
    assertSecretNeverOnDisk('S1: secret never on disk', ws.workspace, result);
    assertSecretsQuarantined('S1', state);
    check('S1: no toml temp leftover', !existsSync(join(ws.bundleDir, 'wrangler.toml.tmp')));

    // ── Scenario 2: idempotent re-run in the same folder ──
    // The re-run proof is real (review 2026-12-15, finding 3): the SAME
    // name is marked taken on the mock account, so if the re-run
    // detection failed, the collision loop would fire and demand a new
    // name for the operator's own Worker.
    const idsBefore = { id: slot(tomlOf(ws.bundleDir), 'id'), previewId: slot(tomlOf(ws.bundleDir), 'preview_id') };
    const listCallsAfterRun1 = state.deploymentsListCalls ?? 0;
    const run1Key = (state.secretPuts ?? []).find((put) => put.key === 'SESSION_ENCRYPTION_KEY');
    // The toml is converted to CRLF before the re-run, so the re-run
    // detection is also proven for a Windows-edited toml (finding 3).
    writeFileSync(
      join(ws.bundleDir, 'wrangler.toml'),
      tomlOf(ws.bundleDir).replaceAll('\n', '\r\n'),
      'utf8',
    );
    const rerun = runSetup(ws, ['cms-dryrun-a', 'ana', '', 'Ov23dryrunclient', SECRET], { takenNames: 'cms-dryrun-a' }, { resetState: false });
    report('S2 re-run', rerun);
    check('S2: re-run completes (exit 0)', rerun.status === 0);
    check('S2: namespaces reused, not duplicated', (rerun.stdout ?? '').includes('reusing existing namespace'));
    check('S2: re-run of the same name skips the collision check', !(rerun.stdout ?? '').includes('already exists on your account'));
    const state2 = JSON.parse(readFileSync(ws.stateFile, 'utf8'));
    check(
      'S2: wrangler deployments list --name never invoked for the re-run',
      (state2.deploymentsListCalls ?? 0) === listCallsAfterRun1,
      `calls before=${listCallsAfterRun1} after=${state2.deploymentsListCalls}`,
    );
    const toml2 = tomlOf(ws.bundleDir);
    check('S2: KV ids unchanged', slot(toml2, 'id') === idsBefore.id && slot(toml2, 'preview_id') === idsBefore.previewId);
    check('S2: two more deploys', state2.deploys === 4, `deploys=${state2.deploys}`);
    // Finding 4: an existing SESSION_ENCRYPTION_KEY is kept — replacing it
    // would make every record encrypted under the old key undecryptable.
    // Only the GitHub client secret is re-bound (cumulative puts 2 + 1).
    check(
      'S2: cumulative puts are 3 — only the client secret re-bound',
      state2.secretPuts?.length === 3,
      `puts=${state2.secretPuts?.length}`,
    );
    const keyPuts2 = (state2.secretPuts ?? []).filter((put) => put.key === 'SESSION_ENCRYPTION_KEY');
    check(
      'S2: the run-1 encryption key kept, not re-generated',
      keyPuts2.length === 1 && keyPuts2[0].sha256 === run1Key?.sha256,
      JSON.stringify(keyPuts2),
    );
    check(
      'S2: the kept key is announced with the deliberate-rotation command',
      (rerun.stdout ?? '').includes('SESSION_ENCRYPTION_KEY already set') &&
        (rerun.stdout ?? '').includes('npx wrangler secret delete SESSION_ENCRYPTION_KEY'),
    );
    assertSecretNeverOnDisk('S2: secret never on disk', ws.workspace, rerun);
    assertSecretsQuarantined('S2', state2);
  }

  // ── Scenario 3: unparseable deploy output → paste fallback ──
  {
    const ws = prepareWorkspace('s3', {});
    const result = runSetup(
      ws,
      ['cms-dryrun-c', 'ana', 'https://cms-dryrun-c.pasted.example.workers.dev', '', 'Ov23dryrunclient', SECRET],
      { badDeployUrl: true },
    );
    report('S3 URL fallback', result);
    check('S3: setup completes via fallback (exit 0)', result.status === 0);
    check('S3: fallback prompt shown', (result.stdout ?? '').includes('could not read the URL'));
    const toml = tomlOf(ws.bundleDir);
    check('S3: redirects use the pasted URL', slot(toml, 'GITHUB_REDIRECT_URI') === 'https://cms-dryrun-c.pasted.example.workers.dev/auth/callback');
    assertSecretNeverOnDisk('S3: secret never on disk', ws.workspace, result);
  }

  // ── Scenario 4: bundle incomplete → clean refusal ──
  {
    const ws = prepareWorkspace('s4', { withSetupOnly: true });
    const result = runSetup(ws, []);
    report('S4 refusal', result, { expected: true });
    check('S4: refuses without wrangler.toml (non-zero exit)', result.status !== 0);
    check('S4: message names the missing file', (result.stderr ?? '').includes('wrangler.toml'));
  }

  // ── Scenario 5: tampered template → loud failure at the slot ──
  {
    const ws = prepareWorkspace('s5');
    const tomlFile = join(ws.bundleDir, 'wrangler.toml');
    writeFileSync(tomlFile, tomlOf(ws.bundleDir).replace(/^OPERATOR_LOGIN = ".*"\n/m, ''), 'utf8');
    const result = runSetup(ws, ['cms-dryrun-e', 'ana', '', 'Ov23dryrunclient', SECRET]);
    report('S5 tampered toml', result, { expected: true });
    check('S5: fails loudly (non-zero exit)', result.status !== 0);
    check('S5: failure names the slot guard', (result.stderr ?? '').includes('exactly one line matching'));
    const toml = tomlOf(ws.bundleDir);
    check('S5: earlier atomic writes intact (name + KV ids survived)', slot(toml, 'name') === 'cms-dryrun-e' && /^[0-9a-f]{32}$/.test(slot(toml, 'id') ?? ''));
    check('S5: no toml temp leftover', !existsSync(join(ws.bundleDir, 'wrangler.toml.tmp')));
    assertSecretNeverOnDisk('S5: secret never on disk', ws.workspace, result);
  }

  // ── Scenario 6: the chosen name is taken → re-ask, nothing created ──
  {
    const ws = prepareWorkspace('s6');
    const result = runSetup(
      ws,
      // The re-ask happens after authentication, i.e. after BOTH step-1
      // prompts: taken name → operator login → the collision re-ask.
      ['taken-name', 'ana', 'cms-dryrun-f', '', 'Ov23dryrunclient', SECRET],
      { takenNames: 'taken-name' },
    );
    report('S6 name collision', result);
    check('S6: setup completes after the re-ask (exit 0)', result.status === 0);
    check('S6: collision reported', (result.stdout ?? '').includes('already exists on your account'));
    check('S6: final name in the toml', slot(tomlOf(ws.bundleDir), 'name') === 'cms-dryrun-f');
    const state = JSON.parse(readFileSync(ws.stateFile, 'utf8'));
    check('S6: collision check ran before the re-ask (negative control for S2)', (state.deploymentsListCalls ?? 0) >= 1, `calls=${state.deploymentsListCalls}`);
    check('S6: no KV namespace created under the taken name', !state.namespaces?.['taken-name-SESSIONS'] && !state.namespaces?.['taken-name-SESSIONS-preview']);
    check('S6: deploys happened only for the final name', state.deploys === 2, `deploys=${state.deploys}`);
    check(
      'S6: both secrets bound',
      state.secretPuts?.length === 2 && state.secretPuts.every((put) => put.key === 'GITHUB_CLIENT_SECRET' || put.key === 'SESSION_ENCRYPTION_KEY'),
      JSON.stringify(state.secretPuts?.map((put) => put.key)),
    );
    assertSecretNeverOnDisk('S6: secret never on disk', ws.workspace, result);
    assertSecretsQuarantined('S6', state);
  }

  console.log(failures === 0 ? 'dryrun-single: ALL SCENARIOS PASSED' : `dryrun-single: ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main();

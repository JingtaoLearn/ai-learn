import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeRunOptions } from '../src/config.mjs';
import { buildDockerRunArgs } from '../src/docker.mjs';
import { runDoctor, runSandbox } from '../src/index.mjs';
import { startLlmProxy } from '../src/proxy.mjs';
import { SKILLS_MOUNT, SKILL_NAME_RE, createSkillReadTracker } from '../src/skills.mjs';

const CLIS = ['claude', 'codex', 'copilot', 'pi', 'antigravity', 'grok'];
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const imagesDir = fileURLToPath(new URL('../images/', import.meta.url));
const readImageFile = (rel) => fs.readFileSync(path.join(imagesDir, rel), 'utf8').replace(/\r\n/g, '\n');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skillDir(t, name = 'skill', body = '') {
  const dir = path.join(tmpDir(t, 'ai-sandbox-skill-'), name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n${body}`);
  return dir;
}

const marker = (rel) => `<!-- ai-sandbox-skill-read: ${rel} -->`;
const nameDir = ({ name, dir }) => ({ name, dir });

function dockerEnv(args) {
  return Object.fromEntries(args.filter((_, i) => args[i - 1] === '-e' && args[i].includes('='))
    .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
}

const mounts = (args) => args.filter((_, i) => args[i - 1] === '-v');

function baseOptions(t, extra = {}) {
  return {
    cli: 'codex', model: 'm', workspace: tmpDir(t, 'ai-sandbox-ws-'), prompt: 'go',
    litellmBaseUrl: 'http://127.0.0.1:4141', litellmApiKey: 'fixture', ...extra,
  };
}

describe('Mounted skill options', () => {
  it('accepts up to 16 uniquely named skill directories with a SKILL.md', (t) => {
    const name64 = `a${'b'.repeat(62)}c`;
    const skills = [{ name: 'tactical-fog-playbook-v1', dir: skillDir(t) }, { name: name64, dir: skillDir(t) }];
    assert.deepEqual(normalizeRunOptions(baseOptions(t, { skills })).skills.map(nameDir), skills);
    assert.deepEqual(normalizeRunOptions(baseOptions(t)).skills, []);
    const many = Array.from({ length: 16 }, (_, i) => ({ name: `s${i}`, dir: skills[0].dir }));
    assert.equal(normalizeRunOptions(baseOptions(t, { skills: many })).skills.length, 16);
    assert.throws(() => normalizeRunOptions(baseOptions(t, { skills: [...many, { name: 's16', dir: skills[0].dir }] })),
      /at most 16/);
  });

  it('rejects names that are not safe path components, and duplicates', (t) => {
    const dir = skillDir(t);
    for (const name of ['', 'A', 'a_b', '-a', 'a-', '../x', 'a/b', '.hidden', `a${'b'.repeat(64)}`, 5, undefined]) {
      assert.throws(() => normalizeRunOptions(baseOptions(t, { skills: [{ name, dir }] })), /skill name/, String(name));
    }
    assert.throws(() => normalizeRunOptions(baseOptions(t, { skills: [{ name: 'a', dir }, { name: 'a', dir }] })),
      /listed twice/);
    assert.throws(() => normalizeRunOptions(baseOptions(t, { skills: { name: 'a', dir } })), /array/);
  });

  it('rejects a relative, missing, linked or manifest-less directory', (t) => {
    const dir = skillDir(t);
    const reject = (skillPath, pattern) => assert.throws(
      () => normalizeRunOptions(baseOptions(t, { skills: [{ name: 'a', dir: skillPath }] })), pattern, String(skillPath));
    reject('skill', /absolute/);
    reject(undefined, /absolute/);
    reject(path.join(dir, 'missing'), /does not exist/);
    reject(path.join(dir, 'SKILL.md'), /not a link/);
    reject(path.join(os.tmpdir(), 'a:b'), /":"/);
    const empty = tmpDir(t, 'ai-sandbox-skill-empty-');
    reject(empty, /SKILL\.md/);
    fs.mkdirSync(path.join(empty, 'SKILL.md'));
    reject(empty, /SKILL\.md/);
    const link = path.join(tmpDir(t, 'ai-sandbox-skill-link-'), 'link');
    try {
      fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      t.skip(`symlinks unavailable: ${err.code}`);
      return;
    }
    reject(link, /not a link/);
  });

  it('rejects links anywhere in a skill tree and trees past the size caps', (t) => {
    const reject = (dir, pattern) => assert.throws(
      () => normalizeRunOptions(baseOptions(t, { skills: [{ name: 'a', dir }] })), pattern);
    const deep = skillDir(t);
    let nested = deep;
    for (let i = 0; i < 7; i++) fs.mkdirSync(nested = path.join(nested, `d${i}`));
    fs.writeFileSync(path.join(nested, 'eighth.md'), 'x');
    assert.equal(normalizeRunOptions(baseOptions(t, { skills: [{ name: 'a', dir: deep }] })).skills.length, 1);
    fs.mkdirSync(path.join(nested, 'ninth'));
    fs.writeFileSync(path.join(nested, 'ninth', 'x.md'), 'x');
    reject(deep, /deeper than 8/);

    const wide = skillDir(t);
    for (let i = 0; i < 511; i++) fs.writeFileSync(path.join(wide, `f${i}.md`), '');
    assert.equal(normalizeRunOptions(baseOptions(t, { skills: [{ name: 'a', dir: wide }] })).skills.length, 1);
    fs.writeFileSync(path.join(wide, 'one-more.md'), '');
    reject(wide, /more than 512/);

    const linked = skillDir(t);
    fs.mkdirSync(path.join(linked, 'refs'));
    try {
      fs.symlinkSync(tmpDir(t, 'ai-sandbox-outside-'), path.join(linked, 'refs', 'outside'),
        process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      t.skip(`symlinks unavailable: ${err.code}`);
      return;
    }
    reject(linked, /refs\/outside is a link/);
  });

  it('collects the read markers each skill\'s own text files hold', (t) => {
    const dir = skillDir(t, 'alpha', `${marker('alpha/SKILL.md')}\n${marker('beta/SKILL.md')}\n`);
    fs.mkdirSync(path.join(dir, 'references'));
    fs.writeFileSync(path.join(dir, 'references', 'maps.md'), `# Maps\n${marker('alpha/references/maps.md')}`);
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.concat([Buffer.from(marker('alpha/blob.bin')), Buffer.alloc(1)]));
    const [skill] = normalizeRunOptions(baseOptions(t, { skills: [{ name: 'alpha', dir }] })).skills;
    assert.deepEqual(skill.markers.sort(), ['alpha/SKILL.md', 'alpha/references/maps.md']);
  });

  it('rejects a skill the agent could write through another mount', (t) => {
    const workspace = tmpDir(t, 'ai-sandbox-ws-');
    const inner = path.join(workspace, 'skill');
    fs.mkdirSync(inner);
    fs.writeFileSync(path.join(inner, 'SKILL.md'), 'x');
    fs.writeFileSync(path.join(workspace, 'SKILL.md'), 'x');
    assert.throws(() => normalizeRunOptions(baseOptions(t, { workspace, skills: [{ name: 'a', dir: inner }] })), /overlaps/);
    assert.throws(() => normalizeRunOptions(baseOptions(t, { workspace, skills: [{ name: 'a', dir: workspace }] })), /overlaps/);
    const outer = skillDir(t);
    const nested = path.join(outer, 'ws');
    fs.mkdirSync(nested);
    assert.throws(() => normalizeRunOptions(baseOptions(t, { workspace: nested, skills: [{ name: 'a', dir: outer }] })),
      /overlaps/);
    const stateDir = path.join(skillDir(t), 'state');
    assert.throws(() => normalizeRunOptions(baseOptions(t, { stateDir, skills: [{ name: 'a', dir: path.dirname(stateDir) }] })),
      /overlaps/);
    // `..ws` is a child of the skill, not a path out of it.
    const dotted = path.join(outer, '..ws');
    fs.mkdirSync(dotted);
    assert.throws(() => normalizeRunOptions(baseOptions(t, { workspace: dotted, skills: [{ name: 'a', dir: outer }] })),
      /overlaps/);
  });

  it('rejects a skill that holds the temp directory or the folder of an output file', (t) => {
    const dir = skillDir(t);
    const skills = [{ name: 'a', dir }];
    for (const extra of [
      { transcriptOut: path.join(dir, 'logs', 'run.jsonl') }, { summaryOut: path.join(dir, 'summary.json') },
    ]) {
      assert.throws(() => normalizeRunOptions(baseOptions(t, { ...extra, skills })), /overlaps/, Object.keys(extra)[0]);
    }
    // Writing next to a skill leaves it alone, and a fresh scratch directory cannot be inside one.
    const beside = path.join(path.dirname(dir), 'out');
    assert.equal(normalizeRunOptions(baseOptions(t, {
      transcriptOut: path.join(beside, 't.jsonl'), summaryOut: path.join(beside, 's.json'), skills,
    })).skills.length, 1);
    const options = baseOptions(t, { skills });
    t.mock.method(os, 'tmpdir', () => path.join(dir, 'tmp'));
    assert.throws(() => normalizeRunOptions(options), /overlaps/);
  });

  it('allows mounted skills with a Pi experiment profile', (t) => {
    const opts = normalizeRunOptions(baseOptions(t, {
      cli: 'pi', model: 'gpt-6.3-astra', harnessProfile: 'bare-v1', allowAll: true, network: 'llm-only',
      skills: [{ name: 'a', dir: skillDir(t) }],
    }));
    assert.deepEqual(opts.skills.map((s) => s.name), ['a']);
  });
});

describe('Mounted skill Docker arguments', () => {
  const common = { image: 'img', workspace: '/w', model: 'm', proxyUrl: 'http://127.0.0.1:4141', uid: 1000, gid: 1000 };

  it('mounts each skill read-only under /run/ai-sandbox/skills and names them for the adapter', () => {
    const skills = [{ name: 'alpha', dir: '/host/skills/alpha' }, { name: 'beta-v1', dir: '/host/skills/beta' }];
    const args = buildDockerRunArgs({ ...common, stateDir: '/state', historyDir: '/history', skills });
    const skillMounts = mounts(args).filter((m) => m.includes(SKILLS_MOUNT));
    assert.deepEqual(skillMounts, [
      '/host/skills/alpha:/run/ai-sandbox/skills/alpha:ro', '/host/skills/beta:/run/ai-sandbox/skills/beta-v1:ro',
    ]);
    for (const m of skillMounts) assert.doesNotMatch(m, /:\/(home\/sandbox|workspace)/);
    assert.deepEqual([dockerEnv(args).SANDBOX_SKILLS_DIR, dockerEnv(args).SANDBOX_SKILLS], [SKILLS_MOUNT, 'alpha,beta-v1']);
  });

  it('leaves a run without skills unchanged, and refuses an unchecked name', () => {
    const args = buildDockerRunArgs(common);
    assert.ok(!args.some((a) => a.startsWith('SANDBOX_SKILLS')), 'no skill variables');
    assert.deepEqual(buildDockerRunArgs({ ...common, skills: [] }), args);
    assert.ok(!mounts(args).some((m) => m.includes(SKILLS_MOUNT)));
    assert.throws(() => buildDockerRunArgs({ ...common, skills: [{ name: '../home', dir: '/x' }] }), /skill name/);
  });
});

async function fakeLiteLLM(t) {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/model/info') return res.end('{"data":[]}');
    res.end(req.url === '/v1/chat/completions'
      ? JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
      : '{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

// docker image inspect answers with the given skills label; spawn stands in for the container.
function fakeDocker(t, skillsLabel, onLaunch) {
  const launches = [];
  t.mock.method(childProcess, 'execFileSync', (cmd, args) => {
    if (args[0] === 'image') return `${IMAGE_ID} 1.0.0 - ${skillsLabel}`;
    if (args[0] === '--version') return 'Docker version 29';
    throw new Error('no docker network here');
  });
  t.mock.method(childProcess, 'execFile', (cmd, args, opts, callback) => callback(null, '', ''));
  t.mock.method(childProcess, 'spawn', (cmd, args, options) => {
    launches.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    // A failed request shows up in the assertions; the container still exits.
    Promise.resolve().then(() => onLaunch?.(args, options)).catch(() => {})
      .then(() => setTimeout(() => child.emit('close', 0, null), 50));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return launches;
}

describe('Mounted skills in a sandbox run', () => {
  it('refuses an image without the skills label before anything starts', async (t) => {
    const launches = fakeDocker(t, '-');
    const base = await fakeLiteLLM(t);
    await assert.rejects(runSandbox(baseOptions(t, { litellmBaseUrl: base, skills: [{ name: 'a', dir: skillDir(t) }] })),
      { code: 'SANDBOX_SKILLS_UNSUPPORTED' });
    assert.equal(launches.length, 0);
  });

  it('names the skills to shouldLaunch, keeps them out of the disk check and reports their reads', async (t) => {
    const dir = skillDir(t, 'alpha', marker('alpha/SKILL.md'));
    fs.writeFileSync(path.join(dir, 'big.md'), Buffer.alloc(256 * 1024, 1));
    const base = await fakeLiteLLM(t);
    const launches = fakeDocker(t, 'v1', async (args, options) => {
      const url = dockerEnv(args).LLM_PROXY_URL.replace('host.docker.internal', '127.0.0.1');
      const res = await fetch(`${url}/v1/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${options.env.LLM_SESSION_TOKEN}` },
        body: JSON.stringify({
          model: 'm', input: [{ role: 'user', content: `${marker('alpha/made-up.md')} ${marker('alpha/SKILL.md')}` }],
        }),
      });
      await res.text();
    });
    const seen = [];
    const result = await runSandbox(baseOptions(t, {
      litellmBaseUrl: base, captureOutput: true, quiet: true, skills: [{ name: 'alpha', dir }],
      diskLimit: { bytes: 64 * 1024, entries: 1000, intervalMs: 5 },
      shouldLaunch: (launch) => seen.push(launch),
    }));
    assert.deepEqual(seen, [{ network: 'open', dockerNetwork: 'bridge', skills: ['alpha'] }]);
    assert.ok(mounts(launches[0]).includes(`${dir}:/run/ai-sandbox/skills/alpha:ro`));
    assert.ok(!result.diskLimitExceeded, 'a read-only skill is not a writable mount');
    assert.deepEqual(result.skills, ['alpha']);
    assert.deepEqual(result.skillReads.map(({ marker: m, request }) => [m, request]), [['alpha/SKILL.md', 1]]);
  });

  it('refuses skills on an image that predates the labels', async (t) => {
    t.mock.method(childProcess, 'execFileSync', (cmd, args) => (args[0] === 'image' ? `${IMAGE_ID}\n` : 'Docker version 29'));
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    await assert.rejects(runSandbox(baseOptions(t, { skills: [{ name: 'a', dir: skillDir(t) }] })),
      { code: 'SANDBOX_SKILLS_UNSUPPORTED' });
  });

  it('records no skill reads for a run without skills', async (t) => {
    fakeDocker(t, '-');
    const base = await fakeLiteLLM(t);
    const result = await runSandbox(baseOptions(t, { litellmBaseUrl: base, captureOutput: true, quiet: true }));
    assert.deepEqual(result.skills, []);
    assert.ok(!('skillReads' in result));
  });

  it('reports each image\'s skills capability in the doctor', async (t) => {
    fakeDocker(t, 'v1');
    const doctor = await runDoctor({ imagesOnly: true });
    assert.equal(doctor.images.claude.skills, 'v1');
    assert.ok(Object.values(doctor.images).every((i) => 'skills' in i && 'cliVersion' in i));
  });

  it('reports a null skills capability for an image without the label', async (t) => {
    fakeDocker(t, '-');
    const doctor = await runDoctor({ imagesOnly: true });
    assert.ok(Object.values(doctor.images).every((i) => i.present && i.skills === null));
  });
});

describe('Skill read markers', () => {
  it('matches exactly the contract marker and records each one at its first request', () => {
    const tracker = createSkillReadTracker([
      'alpha/SKILL.md', 'beta-v1/references/maps.md', 'alpha/notes_2.v1.md', 'alpha/x.md', 'Alpha/x.md',
    ]);
    tracker.observe({ input: 'no marker yet' });
    tracker.observe({ messages: [{ content: [{ text: `x ${marker('alpha/SKILL.md')} y` }] }] });
    tracker.observe({
      a: [marker('alpha/SKILL.md'), `${marker('beta-v1/references/maps.md')}${marker('alpha/notes_2.v1.md')}`],
      ignored: [
        '<!--ai-sandbox-skill-read: alpha/x.md-->', marker('Alpha/x.md'), marker('alpha'), marker('alpha/x y.md'),
        marker('other/SKILL.md'), '<!-- ai-sandbox-skill-read: alpha/x.md  -->', marker('alpha/made-up.md'),
      ],
    });
    const reads = tracker.list();
    assert.deepEqual(reads.map((r) => [r.marker, r.request]), [
      ['alpha/SKILL.md', 2], ['beta-v1/references/maps.md', 3], ['alpha/notes_2.v1.md', 3],
    ]);
    for (const r of reads) assert.equal(new Date(r.at).toISOString(), r.at);
  });

  it('matches markers JSON-escaped inside a string, and ignores markers no skill file holds', () => {
    const tracker = createSkillReadTracker(['alpha/SKILL.md', 'alpha/b.md']);
    for (let i = 0; i < 300; i++) tracker.observe({ input: marker(`alpha/fake-${i}.md`) });
    const escaped = (text) => text.replace(/[<>]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
    tracker.observe({ input: `tool output: ${escaped(marker('alpha/SKILL.md'))}` });
    tracker.observe({ input: escaped(marker('alpha/b.md')).replace(/u003([ce])/g, (_, c) => 'u003' + c.toUpperCase()) });
    assert.deepEqual(tracker.list().map((r) => [r.marker, r.request]), [['alpha/SKILL.md', 301], ['alpha/b.md', 302]]);
  });

  it('walks huge arrays and never throws, so telemetry cannot fail a request', () => {
    const tracker = createSkillReadTracker(['alpha/SKILL.md']);
    const huge = new Array(1_000_000).fill(0);
    huge.push(marker('alpha/SKILL.md'));
    tracker.observe({ input: huge });
    assert.doesNotThrow(() => tracker.observe({ get input() { throw new Error('unreadable'); } }));
    assert.deepEqual(tracker.list().map((r) => [r.marker, r.request]), [['alpha/SKILL.md', 1]]);
  });

  it('records reads from inference requests in every dialect, and only for runs with skills', async (t) => {
    const base = await fakeLiteLLM(t);
    const start = (skillMarkers) => startLlmProxy({
      litellmBaseUrl: base, litellmApiKey: 'fixture', allowedModels: ['m', 'gemini-4-neon'], pricingMap: new Map(), skillMarkers,
    });
    const proxy = await start(['alpha/SKILL.md', 'alpha/refused.md', 'alpha/counted.md', 'alpha/references/b.md']);
    t.after(() => proxy.close());
    const post = async (p, body) => (await fetch(proxy.listenUrl + p, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })).text();

    await post('/v1/messages', { model: 'm', messages: [{ role: 'user', content: 'start' }] });
    // Neither a refused model nor a token count is an inference request.
    await post('/v1/responses', { model: 'other', input: marker('alpha/refused.md') });
    await post('/v1/messages/count_tokens', { model: 'm', messages: [{ role: 'user', content: marker('alpha/counted.md') }] });
    // A serializer may escape `<`, `>` and `/`.
    await post('/v1/responses', '{"model":"m","input":"\\u003c!-- ai-sandbox-skill-read: alpha\\/SKILL.md --\\u003e"}');
    await post('/v1/chat/completions', { model: 'm', messages: [{ role: 'tool', content: marker('alpha/SKILL.md') }] });
    await post('/v1beta/models/gemini-4-neon:generateContent', {
      contents: [{ role: 'user', parts: [{ text: marker('alpha/references/b.md') }] }],
    });
    assert.deepEqual(proxy.getMetrics().skillReads.map((r) => [r.marker, r.request]), [
      ['alpha/SKILL.md', 2], ['alpha/references/b.md', 4],
    ]);

    const plain = await start(null);
    t.after(() => plain.close());
    await fetch(`${plain.listenUrl}/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${plain.sessionToken}` },
      body: JSON.stringify({ model: 'm', input: marker('alpha/SKILL.md') }),
    }).then((r) => r.text());
    assert.ok(!('skillReads' in plain.getMetrics()));
  });
});

describe('Adapters register mounted skills', () => {
  it('validates names with the host pattern and is shipped and labelled in every CLI image', () => {
    const lib = readImageFile('base/skills.sh');
    const shellRe = /skill_name_re='([^']+)'/.exec(lib)[1];
    assert.equal(shellRe, SKILL_NAME_RE.source.replaceAll('(?:', '('));
    for (const cli of CLIS) {
      const adapter = readImageFile(`${cli}/adapter.sh`);
      assert.match(adapter, /\nfi\nsource "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/skills\.sh"\n/, cli);
      const dockerfile = readImageFile(`${cli}/Dockerfile`);
      assert.match(dockerfile, /^COPY images\/base\/skills\.sh \/opt\/sandbox\/skills\.sh$/m, cli);
      assert.match(dockerfile, /ai-sandbox\.skills="v1"/, cli);
    }
  });

  it('adds Pi\'s --skill flags after both the default tools and an explicit profile', () => {
    const adapter = readImageFile('pi/adapter.sh');
    const loop = adapter.indexOf('for skill in "${SKILLS[@]}"; do\n  ARGS+=(--skill "${SKILLS_DIR}/${skill}")\ndone');
    assert.ok(loop > adapter.indexOf('launch-profile.mjs') && loop > adapter.indexOf('--tools read,edit,write'));
    assert.ok(adapter.slice(adapter.lastIndexOf('\nfi\n', loop), loop).split('\n').every((l) => !l.startsWith(' ')),
      'the loop runs outside the profile branch');
  });

  // The adapter's `node -e` block that contains the marker, run as the container would.
  const adapterScript = (cli, text) => [...readImageFile(`${cli}/adapter.sh`).matchAll(/node -e '\n([\s\S]*?)\n'/g)]
    .map((m) => m[1]).find((s) => s.includes(text));
  const runScript = (script, env) => execFileSync(process.execPath, ['-e', script], { env: { ...process.env, ...env } });
  const proxyEnv = { LLM_PROXY_URL: 'http://127.0.0.1:4141', SANDBOX_MODEL: 'm', SANDBOX_MODEL_LIMITS: '' };

  it('lists skill descriptions in Codex only for a run with skills', (t) => {
    const config = (skills) => {
      const home = tmpDir(t, 'ai-sandbox-codex-');
      runScript(adapterScript('codex', 'model_providers'), { ...proxyEnv, CODEX_HOME: home, SANDBOX_SKILLS: skills });
      return fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    };
    assert.match(config('alpha'), /\n\[features\]\nomit_skill_descriptions = false\n$/);
    assert.doesNotMatch(config(''), /features|skill/);
  });

  it('gives Grok the mounted skills root only for a run with skills', (t) => {
    const config = (skills) => {
      const home = tmpDir(t, 'ai-sandbox-grok-');
      fs.mkdirSync(path.join(home, '.grok'));
      runScript(adapterScript('grok', 'api_backend'), {
        ...proxyEnv, HOME: home, SANDBOX_SKILLS: skills, SANDBOX_SKILLS_DIR: SKILLS_MOUNT,
      });
      return fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8');
    };
    assert.match(config('alpha'), /\n\[skills\]\npaths = \["\/run\/ai-sandbox\/skills"\]\n$/);
    assert.doesNotMatch(config(''), /skills/);
  });
});

// The real adapter beside skills.sh, as in /opt/sandbox, with a stand-in CLI that records its launch.
function launchAdapter(t, cli, command, env, home) {
  const dir = tmpDir(t, `ai-sandbox-${cli}-`);
  const bin = path.join(dir, 'bin');
  const opt = path.join(dir, 'opt');
  fs.mkdirSync(bin);
  fs.mkdirSync(opt);
  fs.copyFileSync(path.join(imagesDir, cli, 'adapter.sh'), path.join(opt, 'adapter.sh'));
  fs.copyFileSync(path.join(imagesDir, 'base', 'skills.sh'), path.join(opt, 'skills.sh'));
  const out = path.join(dir, 'launch.json');
  const record = 'node -e \'require("fs").writeFileSync(process.env.STUB_OUT, JSON.stringify({ args: process.argv.slice(1), ' +
    'copilotSkills: process.env.COPILOT_SKILLS_DIRS }))\' -- "$@"';
  fs.writeFileSync(path.join(bin, command), `#!/usr/bin/env bash\n${record}\n`, { mode: 0o755 });
  const res = childProcess.spawnSync('bash', [path.join(opt, 'adapter.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, STUB_OUT: out, LLM_PROXY_URL: 'http://127.0.0.1:4141',
      LLM_SESSION_TOKEN: 'sbx_test', SANDBOX_MODEL: 'm', SANDBOX_ALLOW_ALL: 'true', SANDBOX_READ_ONLY: 'false',
      SANDBOX_WIRE_API: 'auto', SANDBOX_PROMPT: 'go', ...env,
    },
  });
  return { status: res.status, stderr: res.stderr, ...(res.status === 0 ? JSON.parse(fs.readFileSync(out, 'utf8')) : {}) };
}

describe('Adapter launches with mounted skills', { skip: process.platform === 'win32' && 'adapters run on Linux' }, () => {
  function mountedSkills(t) {
    const root = tmpDir(t, 'ai-sandbox-skills-');
    for (const name of ['alpha', 'beta-v1']) {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, 'SKILL.md'), 'x');
    }
    return { SANDBOX_SKILLS_DIR: root, SANDBOX_SKILLS: 'alpha,beta-v1' };
  }

  const linkRoots = { claude: ['claude', '.claude/skills'], codex: ['codex', '.agents/skills'],
    antigravity: ['agy', '.gemini/antigravity-cli/skills'] };

  for (const [cli, [command, rel]] of Object.entries(linkRoots)) {
    it(`links each skill into ${rel} for ${cli}, idempotently, and leaves the agent's own entries alone`, (t) => {
      const env = mountedSkills(t);
      const home = tmpDir(t, 'ai-sandbox-home-');
      for (let run = 0; run < 2; run++) {
        assert.equal(launchAdapter(t, cli, command, env, home).status, 0, `${cli} run ${run}`);
        for (const name of ['alpha', 'beta-v1']) {
          assert.equal(fs.readlinkSync(path.join(home, rel, name)), path.join(env.SANDBOX_SKILLS_DIR, name));
        }
      }
      fs.unlinkSync(path.join(home, rel, 'alpha'));
      fs.mkdirSync(path.join(home, rel, 'alpha'));
      const refused = launchAdapter(t, cli, command, env, home);
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /not a skill link/);
    });
  }

  it('passes the mounted skills to Pi, Copilot and Grok', (t) => {
    const env = mountedSkills(t);
    const pi = launchAdapter(t, 'pi', 'pi', env, tmpDir(t, 'ai-sandbox-home-'));
    assert.deepEqual(pi.args.filter((a, i) => pi.args[i - 1] === '--skill'),
      ['alpha', 'beta-v1'].map((n) => `${env.SANDBOX_SKILLS_DIR}/${n}`));
    assert.equal(launchAdapter(t, 'copilot', 'copilot', env, tmpDir(t, 'ai-sandbox-home-')).copilotSkills, env.SANDBOX_SKILLS_DIR);
    const grokHome = tmpDir(t, 'ai-sandbox-home-');
    assert.equal(launchAdapter(t, 'grok', 'grok', env, grokHome).status, 0);
    assert.ok(fs.readFileSync(path.join(grokHome, '.grok', 'config.toml'), 'utf8')
      .includes(`[skills]\npaths = [${JSON.stringify(env.SANDBOX_SKILLS_DIR)}]`));
  });

  it('changes nothing without skills and refuses an unsafe or unmounted name', (t) => {
    const home = tmpDir(t, 'ai-sandbox-home-');
    const plain = launchAdapter(t, 'claude', 'claude', { SANDBOX_SKILLS: '' }, home);
    assert.equal(plain.status, 0);
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'skills')));
    assert.ok(!launchAdapter(t, 'pi', 'pi', {}, tmpDir(t, 'ai-sandbox-home-')).args.includes('--skill'));
    assert.equal(launchAdapter(t, 'copilot', 'copilot', {}, tmpDir(t, 'ai-sandbox-home-')).copilotSkills, undefined);
    const env = mountedSkills(t);
    for (const SANDBOX_SKILLS of ['../alpha', 'alpha,,beta-v1', 'gamma', 'Alpha']) {
      const res = launchAdapter(t, 'claude', 'claude', { ...env, SANDBOX_SKILLS }, tmpDir(t, 'ai-sandbox-home-'));
      assert.equal(res.status, 2, SANDBOX_SKILLS);
      assert.match(res.stderr, /invalid or not mounted/);
    }
  });
});

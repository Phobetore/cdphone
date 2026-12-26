import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolError } from '../src/core/errors.js';
import { loadBuiltin, loadTrial, runTrial, validateParams } from '../src/trial/runner.js';
import type { TrialMeta } from '../src/trial/types.js';
import { webglChrome } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { html, openPage, serve } from './helpers/page.js';
import { tempDir } from './helpers/system.js';

const timeoutMs = 10_000;
const fixture = (name: string) => join(import.meta.dirname, 'fixtures', 'trials', name);

function write(t: TestContext, source: string): string {
  const file = join(tempDir(t), "l'été #1 100%.js");
  writeFileSync(file, source);
  return file;
}

const META = "export const meta = { name: 'temporary', description: 'Written by a test.', params: {} };\n";
const RUN = 'export default function run() { return { result: 1 }; }\n';

test('loadTrial reads meta and a stable sha256 hash', async () => {
  const file = fixture('echo.js');
  const content = readFileSync(file);
  const loaded = await loadTrial(file);
  assert.deepEqual(loaded, {
    meta: { name: 'echo', description: 'Returns its input.', params: { text: { type: 'string', required: true } } },
    source: content.toString('utf8'),
    hash: createHash('sha256').update(content).digest('hex'),
    file,
  });
  assert.equal((await loadTrial(file)).hash, loaded.hash);
});

test('loadTrial reads a file again once it has changed', async (t) => {
  const file = write(t, META + RUN);
  const before = await loadTrial(file);
  writeFileSync(file, META.replace('temporary', 'renamed') + RUN);
  const after = await loadTrial(file);
  assert.deepEqual([before.meta.name, after.meta.name], ['temporary', 'renamed']);
  assert.notEqual(after.hash, before.hash);
});

test('loadTrial refuses a static import with bad_usage, without loading the other module', async (t) => {
  const trace = join(tempDir(t), 'loaded');
  const writesTrace = `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(trace)}, "");`;
  const other = `'data:text/javascript,${encodeURIComponent(`${writesTrace} export const a = 1; export default a;`)}'`;
  for (const statement of [
    `import a from ${other};`,
    `import ${other};`,
    `import{a}from${other};`,
    `import * as a\nfrom ${other};`,
    `  import a from ${other};`,
    `const b = 1; import a from ${other};`,
    `export { a } from ${other};`,
    `export * from ${other};`,
  ]) {
    await assert.rejects(
      loadTrial(write(t, `${META}${statement}\n${RUN}`)),
      (e) => failsWith('bad_usage', /été #1 100%\.js:2: /)(e) && /no import/.test((e as ToolError).hint),
      statement,
    );
  }
  assert.ok(!existsSync(trace));
  await loadTrial(write(t, `${META}await import(${other});\n${RUN}`));
  assert.ok(existsSync(trace), 'the other module leaves no trace even when it is loaded');
});

test('loadTrial refuses a file that is not a trial with bad_usage', async (t) => {
  await assert.rejects(loadTrial(fixture('absent.js')), failsWith('bad_usage', /absent\.js/));

  const withMeta = (meta: string) => `export const meta = ${meta};\n${RUN}`;
  const withSize = (spec: string) => withMeta(`{ name: 'x', description: 'd', params: { size: ${spec} } }`);
  for (const [source, message] of [
    ['', /"export const meta ="/],
    [RUN, /"export const meta ="/],
    [META, /"export default"/],
    [META + META + RUN, /"export const meta =".*2/],
    [META + RUN + RUN, /"export default".*2/],
    [`${META} ${RUN}`, /"export default"/],
    [`${META}export const other = 1;\n${RUN}`, /:2: .*export/],
    [`${META}const broken = ;\n${RUN}`, /:2: /],
    [`${META}import.meta.url;\n${RUN}`, /:2: .*import\.meta/],
    [`${META}export default 5;\n`, /default export .*function/],
    [`${META}document.title = 'loaded';\n${RUN}`, /document is not defined/],
    [`${META}await import('./other.js');\n${RUN}`, /from "[^"]*été #1 100%\.js"/],
    [withMeta('null'), /meta must be an object/],
    [withMeta("{ name: 'x', description: 'd', params: {}, check: () => true }"), /meta must hold only data/],
    [withMeta("{ description: 'd', params: {} }"), /meta\.name/],
    [withMeta("{ name: 'x', params: {} }"), /meta\.description/],
    [withMeta("{ name: 'x', description: 'd' }"), /meta\.params/],
    [withSize("'number'"), /meta\.params\.size must have a type/],
    [withSize("{ type: 'int' }"), /meta\.params\.size must have a type/],
    [withSize("{ type: 'number', default: '1' }"), /meta\.params\.size\.default must be of type number/],
  ] as const) {
    await assert.rejects(loadTrial(write(t, source)), failsWith('bad_usage', message), source);
  }
});

test('loadTrial does not wait for ever for a file that never finishes loading', { timeout: 20_000 }, async (t) => {
  await Promise.all(([
    ['while (true) {}', /did not finish within/],
    ['setInterval(() => {}, 1000); await new Promise(() => {});', /did not finish within/],
    ['await new Promise(() => {});', /stopped before its end/],
  ] as const).map(([code, message]) => (
    assert.rejects(loadTrial(write(t, `${META}${code}\n${RUN}`)), failsWith('bad_usage', message), code)
  )));
});

test('an error that comes after meta never makes a trial unusable, even when this process is busy', async (t) => {
  const block = () => { for (const end = performance.now() + 20; performance.now() < end;); };
  const busy = setInterval(block, 1);
  cleanUp(t, () => clearInterval(busy));
  for (const code of ["Promise.reject(new Error('late'));", "setTimeout(() => { throw new Error('late'); });"]) {
    const file = write(t, `${META}${code}\n${RUN}`);
    const loaded = await Promise.all(Array.from({ length: 20 }, () => loadTrial(file)));
    assert.ok(loaded.every(({ meta }) => meta.name === 'temporary'));
  }
});

test('the top-level code of a trial cannot stop this process, nor go on once meta is read', async (t) => {
  const output = t.mock.method(process.stdout, 'write');
  const trace = join(tempDir(t), 'trace');
  const leavesTrace = `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(trace)}, '')`;
  for (const code of [
    "Promise.reject(new Error('from a trial'));",
    "setTimeout(() => { throw new Error('from a trial'); });",
    `setTimeout(() => ${leavesTrace}, 200);`,
    "console.log('from a trial');",
  ]) {
    assert.equal((await loadTrial(write(t, `${META}${code}\n${RUN}`))).meta.name, 'temporary', code);
  }
  await assert.rejects(
    loadTrial(write(t, `${META}process.exit();\n${RUN}`)),
    failsWith('bad_usage', /été #1 100%\.js: its top-level code stopped before its end/),
  );
  await sleep(300);
  assert.ok(!existsSync(trace), 'a timer of the trial went on');
  assert.ok(!output.mock.calls.some(({ arguments: [text] }) => String(text).includes('from a trial')));
});

test('validateParams applies defaults, rejects missing / unknown / mistyped params with bad_usage', () => {
  const meta: TrialMeta = {
    name: 'draw',
    description: 'Draws a scene.',
    params: {
      scene: { type: 'string', required: true },
      size: { type: 'number', default: 256 },
      smooth: { type: 'boolean', default: false },
      uniforms: { type: 'object' },
    },
  };
  assert.deepEqual(validateParams(meta, { scene: 'sea' }), { scene: 'sea', size: 256, smooth: false });
  assert.deepEqual(validateParams(meta, { scene: 'sea', size: undefined }), { scene: 'sea', size: 256, smooth: false });
  const all = { scene: '', size: 0, smooth: true, uniforms: { time: [1, null] } };
  assert.deepEqual(validateParams(meta, all), all);

  for (const [params, message] of [
    [{}, /"scene" is required/],
    [{ scene: undefined }, /"scene" is required/],
    [{ scene: 'sea', colour: 'red' }, /unknown parameter "colour"/],
    [{ scene: 'sea', toString: 'x' }, /unknown parameter "toString"/],
    [JSON.parse('{ "scene": "sea", "__proto__": {} }'), /unknown parameter "__proto__"/],
    [{ scene: 3 }, /"scene" must be of type string/],
    [{ scene: null }, /"scene" must be of type string/],
    [{ scene: 'sea', size: '256' }, /"size" must be of type number/],
    [{ scene: 'sea', size: NaN }, /"size" must be of type number/],
    [{ scene: 'sea', smooth: 0 }, /"smooth" must be of type boolean/],
    [{ scene: 'sea', uniforms: null }, /"uniforms" must be of type object/],
    [{ scene: 'sea', uniforms: [1] }, /"uniforms" must be of type object/],
  ] as const) {
    assert.throws(
      () => validateParams(meta, params),
      (e) => failsWith('bad_usage', message)(e) && /scene \(string, required\)/.test((e as ToolError).hint),
      String(message),
    );
  }
});

test('validateParams does not take what every object inherits for a parameter', () => {
  const text = { type: 'string' } as const;
  const meta: TrialMeta = {
    name: 'x',
    description: '',
    params: { constructor: { ...text, default: 'a' }, toString: text, valueOf: { ...text, required: true } },
  };
  assert.deepEqual(validateParams(meta, { valueOf: 'b' }), { constructor: 'a', valueOf: 'b' });
  assert.throws(() => validateParams(meta, {}), failsWith('bad_usage', /"valueOf" is required/));
});

test('runTrial echo returns { result: { text: "héllo" } }', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const echo = await loadTrial(fixture('echo.js'));
  for (const text of ['héllo', '"\'`${1}\\\n\u2028</script>']) {
    assert.deepEqual(await runTrial(opened.page, echo, { text }, { timeoutMs }), { result: { text } });
  }
  await assert.rejects(runTrial(opened.page, echo, {}, { timeoutMs }), failsWith('bad_usage', /"text" is required/));
});

test('runTrial passes the parameters and the images along as they are', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const trial = await loadTrial(write(t, [
    'export const meta = {',
    "  name: 'shot', description: '',",
    "  params: { scale: { type: 'number', default: 2 }, data: { type: 'object' } },",
    '};',
    'export default ({ scale, data }) => ({',
    "  result: [scale, Object.entries(data)], images: { canvas: 'iVBORw0KGgo=' },",
    '});',
  ].join('\n')));
  // Written in a script, this key would set the prototype of the object instead.
  const params = JSON.parse('{ "data": { "__proto__": [1] } }');
  assert.deepEqual(
    await runTrial(opened.page, trial, params, { timeoutMs }),
    { result: [2, [['__proto__', [1]]]], images: { canvas: 'iVBORw0KGgo=' } },
  );
});

test('runTrial takes every form of default export, and leaves nothing in the page', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.valueOf('window.known = new Set(Reflect.ownKeys(window)); 0');
  for (const source of [
    `${META}export default function () { return { result: 1 }; }\n(() => {})();`,
    `${META}export default async function() { return { result: 1 }; }`,
    `${META}export default async () => ({ result: 1 });`,
    `${META}export default run;\nfunction run() { return { result: 1 }; }`,
    `const named = été.name;
export default async function été() { return { result: named === 'été' && typeof été === 'function' ? 1 : 0 }; }
${META}`,
    `\uFEFF${META.trim()}\r\nexport  default  function $run() { return { result: this === undefined ? 1 : 0 }; } // `,
    `${META}const text = \`
import nothing
\`;
${RUN}`,
    `${META}const one = await Promise.resolve(1);\nexport default () => ({ result: one })`,
    `${META}run.value = 1;\nexport default /* main */ function run() { return { result: run.value }; }`,
    `${META}export default // main * /\n/* the **\n * function */ async /**/ function/**/() { return { result: 1 }; }
(() => {})();`,
    `${META}export default function /* main */ run /**/ () { return { result: typeof run === 'function' ? 1 : 0 }; }`,
    `export // first\nconst /* second */ meta /* third */ = { name: 'x', description: '', params: {} };\n${RUN}`,
    `${META}export default ${'// '.repeat(50)}${'/**/ '.repeat(50)}\n${'/**/ '.repeat(50)}() => ({ result: 1 });`,
  ]) {
    const trial = await loadTrial(write(t, source));
    assert.deepEqual(await runTrial(opened.page, trial, {}, { timeoutMs }), { result: 1 }, source);
  }
  const added = await opened.valueOf('Reflect.ownKeys(window).filter((key) => !known.has(key)).map(String)');
  assert.deepEqual(added, ['known']);
});

test('a trial that throws → page_exception carrying its message', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await assert.rejects(
    runTrial(opened.page, await loadTrial(fixture('broken.js')), {}, { timeoutMs }),
    (e) => {
      failsWith('page_exception', /^Uncaught Error: no such scene$/)(e);
      const { url, line } = (e as ToolError).details as { url: string; line: number };
      assert.deepEqual({ url, line }, { url: 'broken.js', line: 4 });
      return true;
    },
  );
});

test('an error in a trial gives its line, even when the exports take several lines', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [start, line] of [
    ['export default function run() {', 1],
    ['export default\n\nasync function run() {', 3],
    ['export\r\ndefault\r\nfunction\r\n() {', 4],
    ['export default\n() => {', 2],
    ['export default // main\n/*\n*/ function run() {', 3],
  ] as const) {
    for (const meta of [META, META.replace('export const meta', 'export\nconst\n\nmeta\n')]) {
      const source = `${meta}${start} throw new Error('no such scene'); }`;
      const trial = await loadTrial(write(t, source));
      await assert.rejects(runTrial(opened.page, trial, {}, { timeoutMs }), (e: ToolError) => {
        assert.equal((e.details as { line: number }).line, meta.split('\n').length - 1 + line, source);
        return failsWith('page_exception', /no such scene/)(e);
      });
    }
  }
});

test('a trial that returns no result property → trial_failed', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const run = async (returned: string) => {
    const trial = await loadTrial(write(t, `${META}export default async () => { return ${returned}; };`));
    return runTrial(opened.page, trial, {}, { timeoutMs });
  };
  for (const returned of [
    '', 'null', '{}', '[1]', '"result"', '{ text: "x" }', '{ result: undefined }', 'new Map()', 'document.body',
  ]) {
    await assert.rejects(
      run(returned),
      (e) => failsWith('trial_failed', /"temporary"/)(e) && /"result"/.test((e as ToolError).hint),
      returned,
    );
  }
  for (const value of [null, false, 0, '']) {
    assert.deepEqual(await run(`{ result: ${JSON.stringify(value)} }`), { result: value });
  }
});

test('a trial that does not finish in time → timeout, and the page goes on', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const body of ['await new Promise(() => {});', 'while (true) {}']) {
    const trial = await loadTrial(write(t, `${META}export default async () => { ${body} };`));
    await assert.rejects(runTrial(opened.page, trial, {}, { timeoutMs: 300 }), failsWith('timeout'), body);
    assert.equal(await opened.valueOf('1 + 1'), 2);
  }
});

test('loadBuiltin refuses an unknown name with bad_usage, and lists the trials it has', async () => {
  for (const name of ['core.page', '../builtin/core.page-info', 'CORE.PAGE-INFO', '']) {
    await assert.rejects(
      loadBuiltin(name),
      (e) => failsWith('bad_usage', /no built-in trial/)(e) && /core\.page-info/.test((e as ToolError).hint),
      name,
    );
  }
});

async function openWebglPage(t: TestContext) {
  const chrome = await webglChrome(t);
  return chrome && openPage(t, chrome);
}

interface PageInfo {
  webgl2: {
    renderer: string;
    unmaskedRenderer: string;
    extensions: string[];
    maxTextureSize: number;
    precision: Record<'vertex' | 'fragment', Record<'highp' | 'mediump', object>>;
  } & Record<string, unknown>;
}

test('core.page-info reports webgl2 with a renderer string and an extensions array', async (t) => {
  const opened = await openWebglPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  // A script of the page may give these names to variables of its own.
  await page.navigate(html('<script>const screen = null, innerWidth = null, devicePixelRatio = null;</script>'), {
    timeoutMs,
  });
  const trial = await loadBuiltin('core.page-info');
  assert.equal(trial.meta.name, 'core.page-info');
  const { result } = await runTrial(page, trial, {}, { timeoutMs });

  const { webgl2, ...others } = result as PageInfo;
  assert.deepEqual(others, {
    ...await valueOf(`({
      userAgent: navigator.userAgent,
      devicePixelRatio: window.devicePixelRatio,
      screen: { width: window.screen.width, height: window.screen.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    })`) as object,
    webgl1: { supported: true },
    diagnostics: null,
  });

  const { extensions, precision, maxTextureSize, ...texts } = webgl2;
  assert.ok(Array.isArray(extensions) && extensions.includes('EXT_color_buffer_float'), String(extensions));
  assert.ok(maxTextureSize >= 2048);
  const highp = { rangeMin: 127, rangeMax: 127, precision: 23 };
  assert.deepEqual(precision.fragment.highp, highp);
  assert.deepEqual(precision.vertex.highp, highp);
  for (const shader of [precision.vertex, precision.fragment]) {
    assert.deepEqual(Object.keys(shader), ['highp', 'mediump']);
    assert.deepEqual(Object.keys(shader.mediump), ['rangeMin', 'rangeMax', 'precision']);
  }
  assert.match(texts.unmaskedRenderer, /SwiftShader/);
  assert.match(String(texts.version), /^WebGL 2\.0/);
  assert.match(String(texts.shadingLanguageVersion), /^WebGL GLSL ES 3\.00/);
  for (const name of ['renderer', 'vendor', 'unmaskedVendor']) {
    assert.ok(typeof texts[name] === 'string' && texts[name] !== '', name);
  }
  assert.equal(texts.supported, true);
});

test('core.page-info asks for the precision of each shader type and of each float type', async (t) => {
  const opened = await openWebglPage(t);
  if (!opened) return;
  // A graphics card of a PC gives the same answer to the four questions.
  await opened.valueOf(`WebGL2RenderingContext.prototype.getShaderPrecisionFormat = (shader, float) => ({
    rangeMin: shader, rangeMax: float, precision: 10,
  }); 0`);
  const { result } = await runTrial(opened.page, await loadBuiltin('core.page-info'), {}, { timeoutMs });
  const expected = await opened.valueOf(`(({ VERTEX_SHADER, FRAGMENT_SHADER, HIGH_FLOAT, MEDIUM_FLOAT }) => {
    const answers = (rangeMin) => ({
      highp: { rangeMin, rangeMax: HIGH_FLOAT, precision: 10 },
      mediump: { rangeMin, rangeMax: MEDIUM_FLOAT, precision: 10 },
    });
    return { vertex: answers(VERTEX_SHADER), fragment: answers(FRAGMENT_SHADER) };
  })(WebGL2RenderingContext)`);
  assert.deepEqual((result as PageInfo).webgl2.precision, expected);
});

test('core.page-info tells when WebGL is missing', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.valueOf('HTMLCanvasElement.prototype.getContext = () => null; 0');
  const { result } = await runTrial(opened.page, await loadBuiltin('core.page-info'), {}, { timeoutMs });
  const { webgl2, webgl1 } = result as Record<string, unknown>;
  assert.deepEqual({ webgl2, webgl1 }, { webgl2: { supported: false }, webgl1: { supported: false } });
});

test('core.page-info works on an SVG image', async (t) => {
  const opened = await openWebglPage(t);
  if (!opened) return;
  await opened.page.navigate('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', { timeoutMs });
  const { result } = await runTrial(opened.page, await loadBuiltin('core.page-info'), {}, { timeoutMs });
  assert.equal((result as PageInfo).webgl2.supported, true);
});

test('core.page-info does not take the WebGL context of the page away', async (t) => {
  const opened = await openWebglPage(t);
  if (!opened) return;
  await opened.valueOf('window.gl = document.createElement("canvas").getContext("webgl2"); 0');
  const trial = await loadBuiltin('core.page-info');
  // Chrome drops the oldest context of a page that has more than 16 of them.
  for (let i = 0; i < 12; i++) await runTrial(opened.page, trial, {}, { timeoutMs });
  assert.equal(await opened.valueOf('gl.isContextLost()'), false);
});

test('core.page-info returns diagnostics from the page hook when present', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page } = opened;
  const trial = await loadBuiltin('core.page-info');
  const diagnosticsOf = async (hook: string) => {
    await page.navigate(html(`<script>window.__cdphone = ${hook}</script>`), { timeoutMs });
    return ((await runTrial(page, trial, {}, { timeoutMs })).result as { diagnostics: unknown }).diagnostics;
  };
  assert.deepEqual(
    await diagnosticsOf('{ scene: "sea", async diagnostics() { return { scene: this.scene, frames: 3 }; } }'),
    { scene: 'sea', frames: 3 },
  );
  assert.equal(await diagnosticsOf('{ ready: Promise.resolve() }'), null);
  assert.equal(await diagnosticsOf('{ async diagnostics() {} }'), null);
  await assert.rejects(
    diagnosticsOf('{ async diagnostics() { throw new Error("no scene yet"); } }'),
    failsWith('page_exception', /no scene yet/),
  );
});

test('core.page-info works on a page whose security policy forbids everything', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const site = await serve(t, {
    '/': (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" });
      res.end('<title>strict</title><script>document.title = "not strict"</script>');
    },
  });
  await opened.page.navigate(`${site}/`, { timeoutMs });
  assert.equal(await opened.valueOf('document.title'), 'strict');
  const { result } = await runTrial(opened.page, await loadBuiltin('core.page-info'), {}, { timeoutMs });
  assert.equal((result as { userAgent: string }).userAgent, await opened.valueOf('navigator.userAgent'));
});

import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.dirname(fileURLToPath(import.meta.url));
const engine = path.resolve(root, '../perf-gs-master/perf-gs-master');
const runs = process.env.GSP_RUNS_DIR ? path.resolve(process.env.GSP_RUNS_DIR) : path.join(root, 'runs');
const localPython = path.join(engine, '.venv', 'Scripts', 'python.exe');
const productPython = path.join(root, '.venv', 'Scripts', 'python.exe');
const python = process.env.GSP_PYTHON || [productPython, localPython].find(file => existsSync(file)) || 'python';
const port = Number(process.env.GSP_PORT || 8787);
const origin = 'http://127.0.0.1:' + port;
const imagePattern = /\.(jpg|jpeg|png)$/i;
const osgConverter = process.env.GSP_OSGB_CONVERTER || path.join(root, '.tools', '3dtile', '3dtile.exe');
const execute = promisify(execFile);
let active = null;

async function lasHeader(file) {
  const handle = await open(file, 'r');
  try {
    const data = Buffer.alloc(375);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead < 227 || data.toString('ascii', 0, 4) !== 'LASF') throw Error('Некорректный заголовок LAS');
    const major = data[24], minor = data[25];
    const headerSize = data.readUInt16LE(94);
    if (major !== 1 || minor > 4 || headerSize < (minor === 4 ? 375 : minor === 3 ? 235 : 227) || bytesRead < headerSize && headerSize <= 375) throw Error('Некорректная версия или размер заголовка LAS');
    const pointOffset = data.readUInt32LE(96);
    const count = minor === 4 && data.readBigUInt64LE(247) || BigInt(data.readUInt32LE(107));
    const recordSize = data.readUInt16LE(105);
    const fileSize = (await handle.stat({ bigint: true })).size;
    const format = data[104];
    const minimumSizes = [20, 28, 26, 34, 57, 63, 30, 36, 38, 59, 67];
    if (format >= minimumSizes.length || recordSize < minimumSizes[format] || pointOffset < headerSize || count === 0n ||
        BigInt(pointOffset) + count * BigInt(recordSize) > fileSize) throw Error('Ожидается непустой несжатый LAS с полными записями точек');
    const bounds = [179, 195, 211].map(offset => [data.readDoubleLE(offset + 8), data.readDoubleLE(offset)]);
    const scale = [131, 139, 147].map(offset => data.readDoubleLE(offset));
    if (bounds.some(([min, max]) => !Number.isFinite(min) || !Number.isFinite(max) || min > max) ||
        scale.some(value => !Number.isFinite(value) || value <= 0)) throw Error('Некорректные границы или масштаб LAS');
    const offset = [155, 163, 171].map(index => data.readDoubleLE(index));
    if (offset.some(value => !Number.isFinite(value))) throw Error('Некорректное смещение координат LAS');
    return { count: String(count), bounds, scale, offset, pointOffset, recordSize, format, version: major + '.' + minor };
  } finally {
    await handle.close();
  }
}

function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value.trim())) throw Error('Укажите абсолютный путь: ' + label);
  return path.normalize(value.trim());
}

async function listImages(directory, recursive = false) {
  const files = await readdir(directory, { withFileTypes: true, recursive });
  return files.filter(file => file.isFile() && imagePattern.test(file.name))
    .map(file => path.join(file.parentPath, file.name)).sort();
}

function parseAlignment(value) {
  if (!value) return null;
  let matrix;
  try { matrix = JSON.parse(value); } catch { throw Error('Матрица LAS должна быть массивом JSON 4 × 4'); }
  if (!Array.isArray(matrix) || matrix.length !== 4 || matrix.some(row =>
    !Array.isArray(row) || row.length !== 4 || row.some(item => !Number.isFinite(item))) ||
    matrix[3].some((value, index) => value !== Number(index === 3))) throw Error('Ожидается числовая матрица 4 × 4 с последней строкой [0,0,0,1]');
  const [a, b, c] = matrix.map(row => row.slice(0, 3));
  const dot = (x, y) => x.reduce((sum, value, i) => sum + value * y[i], 0);
  const norm = dot(a, a);
  if (!Number.isFinite(norm) || norm <= 0 || [b, c].some(row => Math.abs(dot(row, row) / norm - 1) > 1e-5) ||
    [[a, b], [a, c], [b, c]].some(([x, y]) => Math.abs(dot(x, y) / norm) > 1e-5) ||
    dot(a, [b[1] * c[2] - b[2] * c[1], b[2] * c[0] - b[0] * c[2], b[0] * c[1] - b[1] * c[0]]) <= 0) {
    throw Error('Матрица должна задавать перенос, поворот и единый положительный масштаб');
  }
  return matrix;
}

async function inspect(input) {
  const { mode, preset, backend } = input;
  if (!['ground', 'panorama', 'uav1', 'uav5', 'colmap'].includes(mode) ||
      !['ultrafast', 'balanced', 'quality', 'quality+'].includes(preset) ||
      !['vulkan', 'd3d12'].includes(backend)) throw Error('Недопустимый профиль обработки');
  const directory = absolute(input.path, 'съёмка');
  const entries = await readdir(directory, { withFileTypes: true });
  const subdirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  const groups = [];
  const dg6p = mode === 'uav5' && ['A', 'D', 'S', 'W', 'X', 'OPT'].every(name => subdirs.includes(name));
  let las = null;
  const iterations = input.iterations === '' || input.iterations == null ? null : Number(input.iterations);
  if (iterations !== null && (!Number.isInteger(iterations) || iterations < 1 || iterations > 200000)) throw Error('Число итераций должно быть от 1 до 200 000');
  const alignment = ['panorama', 'colmap'].includes(mode) ? parseAlignment(input.alignment) : null;
  if (mode === 'uav5') {
    const lenses = dg6p ? ['A', 'D', 'S', 'W', 'X'] : subdirs.sort();
    if (lenses.length !== 5) throw Error('Папка должна содержать пять подпапок объективов или экспорт DG6P');
    for (const name of lenses) {
      const files = await listImages(path.join(directory, name), true);
      if (files.length < 2) throw Error('Нужно минимум два кадра в группе ' + name);
      groups.push({ name, files });
    }
  } else {
    const files = await listImages(mode === 'colmap' || subdirs.includes('images') ? path.join(directory, 'images') : directory, mode === 'colmap');
    if (files.length < (mode === 'panorama' ? 2 : 3)) throw Error('Недостаточно изображений JPG / PNG');
    groups.push({ name: 'Изображения', files });
    if (mode === 'colmap') {
      const sparse = path.join(directory, 'sparse', '0');
      const candidates = [[path.join(sparse, 'text'), 'txt'], [sparse, 'txt'], [sparse, 'bin']];
      const selected = candidates.find(([folder, ext]) => existsSync(path.join(folder, 'cameras.' + ext)));
      if (!selected || !['cameras', 'images', 'points3D'].every(name => existsSync(path.join(selected[0], name + '.' + selected[1])))) throw Error('В sparse/0 нужна полная модель COLMAP: камеры, снимки и точки');
    }
    if (mode === 'panorama' || mode === 'colmap' && (input.las || alignment)) {
      const file = absolute(input.las, 'LAS');
      if (path.extname(file).toLowerCase() !== '.las') throw Error('Выберите файл .las');
      las = { file, ...await lasHeader(file) };
    }
  }
  return { mode, preset, backend, iterations, path: directory, groups, las, alignment, dg6p };
}

function summary(config) {
  return { ...config, groups: config.groups.map(({ name, files }) => ({ name, count: files.length })) };
}

async function start(config) {
  const id = randomUUID();
  const folder = path.join(runs, id);
  await mkdir(folder, { recursive: true });
  try {
    const manifest = path.join(folder, 'manifest.json');
    await writeFile(manifest, JSON.stringify(config, null, 2));
    const log = createWriteStream(path.join(folder, 'worker.log'));
    log.on('error', error => console.error(error.message));
    const child = spawn(python, ['-u', path.join(root, 'worker.py'), manifest], {
      cwd: folder, windowsHide: true,
      env: { ...process.env, PYTHONPATH: [path.join(engine, 'src'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter), PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on('error', error => log.write('Запуск Python: ' + error.message + '\n'));
    child.on('close', async code => {
      try {
        const output = path.join(folder, 'outputs/train/gsp/output.ply');
        const completed = code === 0 && await stat(output).then(info => info.size > 0, () => false);
        await new Promise(resolve => log.end(resolve));
        await writeFile(path.join(folder, 'result.json'), JSON.stringify({ completed, code }));
      } catch (error) {
        console.error(error.message);
      } finally {
        active = null;
      }
    });
    active = id;
    return id;
  } catch (error) {
    active = null;
    throw error;
  }
}

async function jsonFile(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function status(id) {
  const folder = path.join(runs, id);
  const config = await jsonFile(path.join(folder, 'manifest.json'));
  const result = await jsonFile(path.join(folder, 'result.json')).catch(() => null);
  const log = await open(path.join(folder, 'worker.log'), 'r').then(async handle => {
    try {
      const size = (await handle.stat()).size;
      const buffer = Buffer.alloc(Math.min(size, 24000));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
      return buffer.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  }).catch(() => '');
  const report = result?.completed ? await jsonFile(path.join(folder, 'outputs/train/gsp/final_psnr.json')).catch(() => null) : null;
  const metrics = report && Object.fromEntries(
    ['psnr_srgb', 'ssim_srgb', 'final_n_gaussians', 'n_test_cams', 'n_train_cams'].map(name => [name, report[name]]));
  const stage = await readFile(path.join(folder, 'stage.txt'), 'utf8').catch(() => null);
  const scene = path.join(folder, 'scene');
  const reconstructed = existsSync(path.join(scene, 'sparse', '0', 'cameras.bin')) ||
    existsSync(path.join(scene, 'sparse', '0', 'cameras.txt'));
  const startedAt = (await stat(path.join(folder, 'manifest.json'))).mtimeMs;
  const finishedAt = result
    ? (await stat(path.join(folder, 'result.json'))).mtimeMs
    : id === active ? null : (await stat(path.join(folder, 'worker.log')).catch(() => null))?.mtimeMs ?? null;
  return { id, startedAt, finishedAt, config: summary(config), status: result ? (result.completed ? 'done' : 'failed') : id === active ? 'running' : 'interrupted',
    stage, metrics, log, scene: reconstructed && ['training', 'done'].includes(stage) ? scene : null };
}

function json(res, statusCode, value) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  let data = '';
  for await (const chunk of req.setEncoding('utf8')) {
    data += chunk;
    if (data.length > 16000) throw Error('Слишком длинный запрос');
  }
  return JSON.parse(data);
}

async function sendModel(req, res) {
  let file = absolute((await body(req)).path, 'модель');
  if ((await stat(file)).isDirectory()) {
    const manifest = await jsonFile(path.join(file, 'export.json')).catch(() => null);
    const relative = manifest?.splats?.length === 1 && manifest.splats[0]?.url;
    if (typeof relative !== 'string' || !/^splats\/[\w.-]+\.spz$/i.test(relative)) {
      throw Error('Для папки Viewfinder нужен export.json со ссылкой на один файл в splats. Можно также открыть SPZ напрямую.');
    }
    file = path.join(file, relative);
  }
  const ext = path.extname(file).toLowerCase();
  if (!['.ply', '.osgb', '.spz'].includes(ext)) throw Error('Выберите PLY, OSGB, SPZ или папку экспорта Viewfinder');
  if (!(await stat(file)).isFile()) throw Error('Укажите путь к файлу модели');
  let scratch;
  let assetLink;
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  try {
    let model = file;
    if (ext === '.osgb') {
      if (!existsSync(osgConverter)) throw Error('Конвертер OSGB недоступен. Проверьте установку 3dtile.exe.');
      scratch = await mkdtemp(path.join(tmpdir(), 'gsp-osgb-'));
      model = path.join(scratch, 'model.glb');
      let source = file;
      let env = process.env;
      if (process.platform === 'win32' && /[^\x20-\x7e]/.test(file)) {
        // The Windows converter reads paths through its legacy narrow-character OSG API.
        source = path.join(scratch, 'source.osgb');
        await copyFile(file, source);
        const assets = path.join(scratch, 'assets');
        await symlink(path.dirname(file), assets, 'junction');
        assetLink = assets;
        env = { ...process.env, OSG_FILE_PATH: [assets, process.env.OSG_FILE_PATH].filter(Boolean).join(path.delimiter) };
      }
      try {
        await execute(osgConverter, ['-f', 'gltf', '-i', source, '-o', model], {
          cwd: path.dirname(osgConverter), env, windowsHide: true, timeout: 300000, signal: controller.signal,
        });
      } catch (error) {
        console.error(error.message);
        throw Error(error.killed && !controller.signal.aborted ? 'Превышено время преобразования OSGB' : 'Не удалось преобразовать OSGB');
      }
      const handle = await open(model, 'r').catch(() => null);
      if (!handle) throw Error('OSGB не содержит геометрию, доступную для просмотра');
      try {
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header);
        if (bytesRead !== 12 || header.toString('ascii', 0, 4) !== 'glTF') throw Error('Конвертер OSGB не создал корректную модель GLB');
      } finally {
        await handle.close();
      }
    }
    const info = await stat(model);
    if (res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': { '.osgb': 'model/gltf-binary', '.spz': 'application/x-spz', '.ply': 'application/octet-stream' }[ext],
      'Content-Length': info.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(createReadStream(model), res);
  } finally {
    try {
      if (assetLink) await unlink(assetLink);
      if (scratch) await rm(scratch, { recursive: true, force: true });
    } catch (error) {
      console.error(error.message);
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.headers.host !== '127.0.0.1:' + port || (req.headers.origin && req.headers.origin !== origin)) {
    return json(res, 403, { error: 'Доступ разрешён с локального адреса приложения' });
  }
  try {
    const url = req.url;
    if (req.method === 'GET' && url === '/api/models/example') {
      const config = await jsonFile(path.join(root, 'viewfinder.local.json')).catch(() => null);
      return json(res, 200, { path: typeof config?.path === 'string' ? config.path : null });
    }
    if (req.method === 'POST' && ['/api/check', '/api/start', '/api/models/open', '/api/resume'].includes(url)) {
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return json(res, 403, { error: 'Недопустимый источник запроса' });
      if (url === '/api/models/open') return await sendModel(req, res);
      const payload = await body(req);
      let config;
      if (url === '/api/resume') {
        const { id } = payload;
        if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw Error('Некорректный номер задачи');
        const previous = await status(id);
        if (previous.stage !== 'features' || !['failed', 'interrupted'].includes(previous.status)) throw Error('Возобновление доступно после остановки на извлечении признаков');
        config = { ...await jsonFile(path.join(runs, id, 'manifest.json')), resume_from: id };
      } else {
        config = await inspect(payload);
      }
      if (url === '/api/check') return json(res, 200, summary(config));
      if (active) return json(res, 409, { error: 'Уже выполняется одна задача' });
      active = 'starting';
      return json(res, 202, { id: await start(config) });
    }
    if (req.method === 'GET' && url === '/api/runs') {
      const entries = await readdir(runs, { withFileTypes: true });
      const history = await Promise.all(entries.filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)).map(async entry => {
        const file = path.join(runs, entry.name, 'manifest.json');
        const info = await stat(file).catch(() => null);
        const config = info && await jsonFile(file).catch(() => null);
        return config ? { id: entry.name, date: info.mtimeMs, mode: config.mode, active: entry.name === active } : null;
      }));
      return json(res, 200, history.filter(Boolean).sort((a, b) => b.date - a.date));
    }
    const match = /^\/api\/runs\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(\/(?:ply|preview))?$/.exec(url);
    if (req.method === 'GET' && match) {
      if (!match[2]) return json(res, 200, await status(match[1]));
      const folder = path.join(runs, match[1]);
      const result = await jsonFile(path.join(folder, 'result.json'));
      if (!result.completed) return json(res, 404, { error: 'Модель ещё не готова' });
      const output = path.join(folder, 'outputs/train/gsp');
      const asPly = match[2] === '/ply';
      let file = path.join(output, 'output.ply');
      if (!asPly) {
        const report = await jsonFile(path.join(output, 'final_psnr.json'));
        const index = report.per_cam?.find(camera => camera.in_test_split)?.cam_idx ?? 0;
        if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(report.iters) || report.iters < 0) {
          return json(res, 404, { error: 'Контрольный рендер недоступен' });
        }
        file = path.join(output, 'cams', 'cam_' + String(index).padStart(2, '0'), 'iter_' + String(report.iters).padStart(6, '0') + '.png');
      }
      const info = await stat(file);
      const headers = { 'Content-Type': asPly ? 'application/octet-stream' : 'image/png', 'Content-Length': info.size };
      if (asPly) headers['Content-Disposition'] = 'attachment; filename="output.ply"';
      res.writeHead(200, headers);
      const stream = createReadStream(file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      return stream.pipe(res);
    }
    const asset = { '/': ['index.html', 'text/html'], '/style.css': ['style.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'],
      '/model-viewer.js': ['dist/model-viewer.js', 'text/javascript'] }[url];
    if (req.method !== 'GET' || !Array.isArray(asset)) return json(res, 404, { error: 'Страница не найдена' });
    const contents = await readFile(path.join(root, asset[0]));
    res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(contents);
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    json(res, 400, { error: error.message });
  }
});

await mkdir(runs, { recursive: true });
server.listen(port, '127.0.0.1', () => console.log(origin));

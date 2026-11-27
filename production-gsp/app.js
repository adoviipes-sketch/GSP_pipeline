const $ = id => document.getElementById(id);
const modes = {
  ground: ['Папка с JPG / PNG или подпапкой images. Минимум три кадра.',
    'COLMAP сопоставляет кадры и восстанавливает позы камер. PERF-GS строит модель по снимкам и разреженным точкам.'],
  panorama: ['Минимум две сферические панорамы 2:1 с разных позиций и один несжатый файл LAS.',
    'Из каждой панорамы формируются шесть перспективных кадров с углом обзора 110°. При заданной привязке точки LAS дополняют разреженное облако COLMAP.'],
  uav1: ['Папка с JPG / PNG или подпапкой images. Минимум три кадра.',
    'Исходные кадры проходят штатную фотограмметрическую реконструкцию COLMAP и обучение PERF-GS.'],
  uav5: ['Ровно пять подпапок с JPG / PNG, по одной на объектив. Минимум два кадра на объектив.',
    'COLMAP оценивает параметры каждого объектива отдельно и сопоставляет все кадры совместно. Для использования известной геометрии установки загрузите готовую сцену COLMAP.'],
  colmap: ['Папки images и sparse/0 с моделью COLMAP в текстовом или бинарном виде.',
    'PERF-GS использует готовые положения камер, изображения и разреженные точки.'],
};
const sourceButtons = [...document.querySelectorAll('[data-mode]')];
const stages = [['prepare', 'Подготовка'], ['features', 'Признаки'], ['matching', 'Сопоставление'],
  ['mapping', 'Камеры'], ['undistort', 'Дисторсия'], ['training', 'Обучение'], ['done', 'PLY']];
const states = { running: 'В работе', done: 'Готово', failed: 'Ошибка обработки', interrupted: 'Прервано' };
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 6 });
const drafts = new Map();
const taskTimes = new Map();
const progressRanges = { prepare: [0, 8], features: [8, 28], matching: [28, 55],
  mapping: [55, 78], undistort: [78, 85], training: [85, 97] };
let mode = 'ground';
let viewed = null;
let currentStatus = null;
let sceneToReuse = null;
let generation = 0;
let requestPending = false;

async function api(url, payload) {
  const response = await fetch(url, payload === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Запрос завершился ошибкой');
  return result;
}

function config() {
  return { mode, path: $('source-path').value, las: $('las-path').value,
    alignment: $('alignment').value.trim(), iterations: $('iterations').value,
    preset: $('preset').value, backend: $('backend').value };
}

function message(value, error = false) {
  $('message').hidden = !value;
  $('message').textContent = value;
  $('message').dataset.state = error ? 'failed' : 'done';
}

function applyMode() {
  for (const button of sourceButtons) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  $('mode-title').textContent = sourceButtons.find(button => button.dataset.mode === mode).textContent;
  $('source-hint').textContent = modes[mode][0];
  $('method').textContent = modes[mode][1];
  $('las-field').hidden = !['panorama', 'colmap'].includes(mode);
  $('las-path').required = mode === 'panorama';
  $('model-panel').hidden = mode !== 'colmap';
}

function displayInput(result) {
  $('input-summary').hidden = !result;
  $('groups').replaceChildren(...(result?.groups ?? []).map(group => {
    const row = document.createElement('tr');
    row.insertCell().textContent = group.name;
    row.insertCell().textContent = format.format(group.count);
    return row;
  }));
  const las = result?.las;
  $('las-summary').hidden = !las;
  if (!las) return;
  const rows = [
    ['Версия', las.version], ['Точки', format.format(BigInt(las.count))],
    ...las.bounds.map(([min, max], i) => ['XYZ'[i], format.format(min) + ' … ' + format.format(max)]),
    ['Шаг XYZ', las.scale.map(value => value.toExponential()).join(' / ')],
    ['Режим', result.alignment ? 'Инициализация' : 'Метаданные'],
  ];
  $('las-metrics').replaceChildren(...rows.map(([name, value]) => {
    const row = document.createElement('div');
    const label = document.createElement('dt');
    const content = document.createElement('dd');
    label.textContent = name;
    content.textContent = value;
    row.append(label, content);
    return row;
  }));
}

function displayProgress(run) {
  $('work-progress').hidden = !run;
  if (!run) return;
  const log = run.log ?? '';
  const stage = run.stage;
  const config = run.config;
  const total = config.groups.reduce((sum, group) => sum + group.count, 0);
  const last = expression => [...log.matchAll(expression)].at(-1);
  let detail = stages.find(([key]) => key === stage)?.[1] ?? 'Ожидание запуска';
  let fraction = 0;
  if (stage === 'prepare') {
    const frame = last(/\[gsp\] ([^:\r\n]+): (\d+)\/(\d+) frames/g);
    const groupIndex = config.groups.findIndex(group => group.name === frame?.[1]);
    const panoramas = last(/\[gsp\] (\d+): 6 views/g);
    const prepared = groupIndex >= 0
      ? config.groups.slice(0, groupIndex).reduce((sum, group) => sum + group.count, Number(frame[2]))
      : Number(panoramas?.[1] ?? 0);
    fraction = total ? prepared / total : 0;
    if (prepared) detail = 'Подготовлено кадров ' + prepared + ' / ' + total;
  } else if (['features', 'matching', 'undistort'].includes(stage)) {
    const frame = last(/(?:Processed file|Processing image|Undistorting image)\s*\[(\d+)\/(\d+)\]/g);
    if (frame && Number(frame[2])) {
      fraction = Number(frame[1]) / Number(frame[2]);
      detail += ' · ' + frame[1] + ' / ' + frame[2] + ' кадров';
    }
  } else if (stage === 'mapping') {
    const frame = last(/num_reg_frames=(\d+)/g);
    if (frame && total) {
      fraction = Number(frame[1]) / (total * (config.mode === 'panorama' ? 6 : 1));
      detail = 'Зарегистрировано камер в текущей реконструкции · ' + frame[1];
    }
  } else if (stage === 'training') {
    const step = last(/iter (\d+): train step done/g);
    const maximum = config.iterations ?? (config.preset === 'quality' ? 3500 : config.preset === 'quality+' ? null : 3000);
    if (step) {
      fraction = maximum ? Number(step[1]) / maximum : 0;
      detail = 'Итерации обучения · ' + step[1] + (maximum ? ' / ' + maximum : '');
    }
    if (/\[train\] loop done|computing final per-camera metrics/.test(log)) {
      fraction = 1;
      detail = 'Оценка качества и экспорт PLY';
    }
  }
  const [start, end] = config.mode === 'colmap' && stage === 'training'
    ? [0, 97] : progressRanges[stage] ?? [0, 0];
  const time = taskTimes.get(run.id) ?? {};
  const percent = run.status === 'done' ? 100
    : Math.max(time.percent ?? 0, Math.round(start + (end - start) * Math.min(1, fraction)));
  const started = run.startedAt ?? time.started;
  const finished = run.finishedAt ?? time.finished ?? (run.status !== 'running' && time.running ? Date.now() : null);
  taskTimes.set(run.id, { started, finished, percent, running: run.status === 'running' });
  const stop = run.status === 'running' ? Date.now() : finished;
  const seconds = Number.isFinite(started) && Number.isFinite(stop) ? Math.max(0, Math.floor((stop - started) / 1000)) : null;
  const duration = seconds === null ? '—' : [
    Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60,
  ].map(value => String(value).padStart(2, '0')).join(':');
  $('work-time').textContent = 'Время работы ' + duration;
  $('work-meter').value = percent;
  $('work-progress-label').textContent = percent === 100 ? 'Ход задачи · 100%' : 'Ход задачи · ≈ ' + percent + '%';
  $('work-detail').textContent = run.status === 'done' ? 'Модель PLY готова' : detail;
}

function resultView(run) {
  currentStatus = run?.status ?? null;
  $('run-status').textContent = states[currentStatus] || 'Новая задача';
  $('run-status').dataset.state = currentStatus || '';
  $('launch').disabled = requestPending || currentStatus === 'running';
  const log = $('log');
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  const content = run?.log || (run ? 'Ожидание журнала…' : 'Журнал появится после запуска.');
  if (log.textContent !== content) {
    log.textContent = content;
    if (follow) log.scrollTop = log.scrollHeight;
  }
  const stage = currentStatus === 'done' ? 'done' : run?.stage;
  displayProgress(run);
  $('stages').replaceChildren(...stages.filter(([key]) => mode !== 'colmap' || ['training', 'done'].includes(key)).map(([key, name]) => {
    const item = document.createElement('li');
    item.textContent = name;
    if (stage === key) {
      item.setAttribute('aria-current', 'step');
      item.dataset.state = currentStatus;
    }
    return item;
  }));
  const metrics = run?.metrics;
  $('psnr').textContent = Number.isFinite(metrics?.psnr_srgb) ? metrics.psnr_srgb.toFixed(2) + ' дБ' : '—';
  $('ssim').textContent = Number.isFinite(metrics?.ssim_srgb) ? metrics.ssim_srgb.toFixed(4) : '—';
  $('splats').textContent = Number.isFinite(metrics?.final_n_gaussians) ? format.format(metrics.final_n_gaussians) : '—';
  $('sample').textContent = metrics
    ? 'Кадры оценки: ' + format.format(metrics.n_test_cams) + ' · кадры обучения: ' + format.format(metrics.n_train_cams)
    : 'Оценка появится после обучения.';
  $('download').hidden = currentStatus !== 'done';
  $('view-output').hidden = currentStatus !== 'done';
  if (currentStatus === 'done') $('download').href = '/api/runs/' + run.id + '/ply';
  $('preview-panel').hidden = !metrics;
  if (metrics) {
    const preview = $('preview');
    const url = '/api/runs/' + run.id + '/preview';
    if (preview.getAttribute('src') !== url) {
      preview.hidden = false;
      $('preview-error').hidden = true;
      preview.src = url;
    }
  }
  sceneToReuse = run?.scene ? { path: run.scene, las: run.config.las?.file ?? '' } : null;
  $('reuse-scene').hidden = !sceneToReuse || !['done', 'failed', 'interrupted'].includes(currentStatus);
}

function clearRun() {
  generation++;
  viewed = null;
  displayInput(null);
  resultView(null);
  message('');
  document.querySelectorAll('#history button').forEach(button => button.setAttribute('aria-pressed', 'false'));
}

for (const button of sourceButtons) {
  button.addEventListener('click', () => {
    if (requestPending) return;
    drafts.set(mode, config());
    mode = button.dataset.mode;
    applyMode();
    const draft = drafts.get(mode);
    $('source-path').value = draft?.path ?? '';
    $('las-path').value = draft?.las ?? '';
    $('alignment').value = draft?.alignment ?? '';
    $('alignment-fields').open = !!draft?.alignment;
    $('iterations').value = draft?.iterations ?? '';
    $('preset').value = draft?.preset ?? 'balanced';
    $('backend').value = draft?.backend ?? 'vulkan';
    clearRun();
  });
}

$('source-form').addEventListener('input', clearRun);

async function history(restoreActive = false) {
  const entries = await api('/api/runs');
  for (const entry of entries) taskTimes.set(entry.id, { ...taskTimes.get(entry.id), started: entry.date });
  const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium' });
  $('history').replaceChildren(...entries.map(entry => {
    const button = document.createElement('button');
    const title = sourceButtons.find(item => item.dataset.mode === entry.mode)?.textContent;
    button.textContent = [date.format(entry.date), title].filter(Boolean).join(' · ');
    button.dataset.id = entry.id;
    button.setAttribute('aria-pressed', String(viewed === entry.id));
    button.addEventListener('click', () => {
      if (requestPending) return;
      viewed = entry.id;
      generation++;
      refresh(true);
    });
    return button;
  }));
  const active = restoreActive && entries.find(entry => entry.active);
  if (active && !viewed && generation === 0) {
    viewed = active.id;
    generation++;
    await refresh(true);
  }
}

async function refresh(loadForm = false) {
  const id = viewed;
  const version = generation;
  if (!id) return;
  try {
    const run = await api('/api/runs/' + id);
    if (version !== generation) return;
    if (loadForm) {
      mode = run.config.mode;
      applyMode();
      $('source-path').value = run.config.path;
      $('las-path').value = run.config.las?.file ?? '';
      $('alignment').value = run.config.alignment ? JSON.stringify(run.config.alignment) : '';
      $('alignment-fields').open = !!run.config.alignment;
      $('iterations').value = run.config.iterations ?? '';
      $('preset').value = run.config.preset;
      $('backend').value = run.config.backend;
      message('');
      document.querySelectorAll('#history button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.id === id)));
    }
    displayInput(run.config);
    resultView(run);
    if (run.status === 'running') setTimeout(() => { if (version === generation) refresh(); }, 1200);
  } catch (error) {
    if (version !== generation) return;
    message(error.message, true);
    if (currentStatus === 'running') setTimeout(() => { if (version === generation) refresh(loadForm); }, 3000);
  }
}

async function submit(start) {
  if (requestPending || !$('source-form').reportValidity()) return;
  requestPending = true;
  const payload = config();
  for (const field of $('source-form').elements) field.disabled = true;
  message(start ? 'Подготовка запуска…' : 'Проверка входных данных…');
  try {
    const result = await api(start ? '/api/start' : '/api/check', payload);
    if (start) {
      generation++;
      viewed = result.id;
      taskTimes.set(viewed, { started: Date.now() });
      await refresh();
      history().catch(error => message(error.message, true));
    } else {
      displayInput(result);
    }
    message(start ? '' : 'Структура входных данных проверена.');
  } catch (error) {
    message(error.message, true);
  } finally {
    requestPending = false;
    for (const field of $('source-form').elements) field.disabled = false;
    $('launch').disabled = currentStatus === 'running';
  }
}

$('source-form').addEventListener('submit', event => { event.preventDefault(); submit(true); });
$('check').addEventListener('click', () => submit(false));
let modelUI;
async function openModel(url, payload) {
  if (!modelUI) modelUI = import('/model-viewer.js').then(module => module.bindModelViewer()).catch(error => {
    modelUI = null;
    throw error;
  });
  try {
    await (await modelUI).load(url, payload);
  } catch (error) {
    $('model-status').dataset.state = 'failed';
    $('model-status').textContent = error.message;
  }
}

$('model-form').addEventListener('submit', event => {
  event.preventDefault();
  openModel('/api/models/open', { path: $('model-path').value });
});
api('/api/models/example').then(({ path }) => {
  if (!path) return;
  const example = $('model-example');
  example.hidden = false;
  example.addEventListener('click', () => {
    $('model-path').value = path;
    $('model-form').requestSubmit();
  });
}).catch(() => {
  // The local example is optional. Models can still be opened by path.
});
$('view-output').addEventListener('click', () => {
  if (currentStatus !== 'done') return;
  const url = $('download').href;
  if (mode !== 'colmap') sourceButtons.find(button => button.dataset.mode === 'colmap').click();
  $('model-panel').scrollIntoView({ block: 'start' });
  openModel(url);
});
$('preview').addEventListener('error', () => {
  $('preview').hidden = true;
  $('preview-error').hidden = false;
});
$('reuse-scene').addEventListener('click', () => {
  if (!sceneToReuse || requestPending) return;
  drafts.set(mode, config());
  mode = 'colmap';
  applyMode();
  $('source-path').value = sceneToReuse.path;
  $('las-path').value = sceneToReuse.las;
  $('alignment').value = '';
  $('alignment-fields').open = !!sceneToReuse.las;
  clearRun();
  $('source-path').focus();
});
applyMode();
resultView(null);
history(true).catch(error => message(error.message, true));

const themeKey = 'metapolis-product-theme-v1-gsp';
const colorKeys = ['bg', 'panel', 'fg', 'border', 'accent'];
const colorLabels = ['Фон', 'Панели', 'Текст', 'Границы', 'Акцент'];
const palettes = {
  graphite: ['Графит', '#282c34', '#111418', '#c9e7ef', '#355a66', '#9cdef2'],
  light: ['Светлая', '#f3f5f7', '#ffffff', '#152d39', '#657e89', '#095978'],
  night: ['Полночь', '#191c2f', '#10111d', '#dfe3ff', '#535c82', '#c2b7ff'],
  forest: ['Лес', '#232f29', '#14201a', '#d7ecdf', '#4c7864', '#a4dfbc'],
};
const hex = /^#[0-9a-f]{6}$/i;
const defaults = { preset: 'graphite', custom: null, font: 'sans', density: 'compact' };
const colorInputs = colorKeys.map((key, index) => {
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'color';
  label.append(colorLabels[index], input);
  $('colors').append(label);
  input.addEventListener('change', () => {
    const custom = [...(theme.custom ?? palettes[theme.preset].slice(1))];
    custom[index] = input.value;
    saveTheme({ ...theme, custom });
  });
  return input;
});
const paletteButtons = Object.entries(palettes).map(([key, [label]]) => {
  const button = document.createElement('button');
  button.textContent = label;
  button.addEventListener('click', () => saveTheme({ ...theme, preset: key, custom: null }));
  $('palettes').append(button);
  return [key, button];
});

function parseTheme(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return defaults; }
  if (!data || !Object.hasOwn(palettes, data.preset)) return defaults;
  return {
    preset: data.preset,
    custom: Array.isArray(data.custom) && data.custom.length === colorKeys.length &&
      data.custom.every(color => typeof color === 'string' && hex.test(color)) ? data.custom : null,
    font: data.font === 'mono' ? 'mono' : 'sans',
    density: data.density === 'comfortable' ? 'comfortable' : 'compact',
  };
}

function luminance(color) {
  const channels = color.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
  const [r, g, b] = channels.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}

function renderTheme() {
  const [bg, panel, fg, border, accent] = theme.custom ?? palettes[theme.preset].slice(1);
  const root = document.documentElement;
  const accentText = luminance(accent) > .179 ? '#000000' : '#ffffff';
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
  const readable = contrast(fg, panel) >= 4.5 && contrast(fg, bg) >= 4.5;
  const applied = readable ? [bg, panel, fg, border, accent] : palettes[theme.preset].slice(1);
  colorKeys.forEach((key, i) => {
    root.style.setProperty('--ui-' + key, applied[i]);
    colorInputs[i].value = (theme.custom ?? applied)[i];
  });
  root.style.setProperty('--ui-on-accent', readable ? accentText : luminance(applied[4]) > .179 ? '#000000' : '#ffffff');
  root.dataset.light = String(luminance(applied[1]) > .179);
  root.dataset.font = theme.font;
  root.dataset.density = theme.density;
  $('font').value = theme.font;
  $('density').value = theme.density;
  $('reset-theme').textContent = readable ? 'Сбросить оформление' : 'Сбросить цвета с низким контрастом';
  for (const [key, button] of paletteButtons) button.setAttribute('aria-pressed', String(key === theme.preset && !theme.custom));
}

function saveTheme(value) {
  theme = value;
  try { localStorage.setItem(themeKey, JSON.stringify(value)); } catch { /* Session theme still applies. */ }
  renderTheme();
}

let theme = defaults;
try { theme = parseTheme(localStorage.getItem(themeKey)); } catch { /* Storage may be unavailable. */ }
renderTheme();
$('font').addEventListener('change', event => saveTheme({ ...theme, font: event.target.value }));
$('density').addEventListener('change', event => saveTheme({ ...theme, density: event.target.value }));
$('reset-theme').addEventListener('click', () => saveTheme(defaults));
window.addEventListener('storage', event => {
  if (event.key === themeKey || event.key === null) {
    theme = parseTheme(event.newValue);
    renderTheme();
  }
});

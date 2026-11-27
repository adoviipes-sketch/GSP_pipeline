import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';

function dispose(root) {
  root.removeFromParent();
  root.traverse(object => {
    if (object instanceof SplatMesh) {
      object.dispose();
      return;
    }
    object.geometry?.dispose();
    for (const material of [object.material].flat().filter(Boolean)) {
      for (const value of Object.values(material)) {
        if (value?.isTexture) value.dispose();
      }
      material.dispose();
    }
  });
}

function splatBounds(object) {
  const source = object.extSplats;
  if (!source || source.numSplats < 1000) return object.getBoundingBox();
  const axes = [[], [], []];
  const stride = Math.max(1, Math.floor(source.numSplats / 12000));
  for (let i = 0; i < source.numSplats; i += stride) {
    const { center } = source.getSplat(i);
    const values = [center.x, center.y, center.z];
    if (values.every(Number.isFinite)) values.forEach((value, axis) => axes[axis].push(value));
  }
  const tail = Math.floor(axes[0].length * .01);
  if (!tail) return object.getBoundingBox();
  axes.forEach(values => values.sort((a, b) => a - b));
  return new THREE.Box3(
    new THREE.Vector3(...axes.map(values => values[tail])),
    new THREE.Vector3(...axes.map(values => values.at(-tail - 1))),
  );
}

async function decodeModel(bytes, type) {
  if (type === 'model/gltf-binary') {
    const { scene } = await new GLTFLoader().parseAsync(bytes, '');
    return { object: scene, bounds: new THREE.Box3().setFromObject(scene), label: 'OSGB · полигональная модель' };
  }
  const spz = type === 'application/x-spz';
  const prefix = spz ? '' : new TextDecoder().decode(bytes.slice(0, 64 * 1024));
  const header = prefix.split(/end_header\r?\n/, 1)[0];
  if (!spz && (!/^ply\r?\n/.test(header) || header.length === prefix.length)) throw Error('Некорректный заголовок PLY');
  if (spz || /\bproperty\s+\w+\s+(?:f_dc_0|scale_0)\b/.test(header) || /\belement\s+chunk\s+\d+/.test(header)) {
    const object = new SplatMesh({ fileBytes: new Uint8Array(bytes), fileName: spz ? 'model.spz' : 'model.ply', extSplats: true });
    try {
      await object.initialized;
      return { object, bounds: splatBounds(object), label: (spz ? 'SPZ' : 'PLY') + ' · Gaussian splats', splats: true };
    } catch (error) {
      object.dispose();
      throw error;
    }
  }
  const geometry = new PLYLoader().parse(bytes);
  const vertexColors = geometry.hasAttribute('color');
  let object;
  if (/\belement\s+face\s+[1-9]\d*\b/.test(header)) {
    if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals();
    object = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      color: vertexColors ? 0xffffff : 0xc2cdd7, vertexColors, side: THREE.DoubleSide,
    }));
  } else {
    object = new THREE.Points(geometry, new THREE.PointsMaterial({
      color: vertexColors ? 0xffffff : 0xb2dbea, vertexColors, size: 2, sizeAttenuation: false,
    }));
  }
  geometry.computeBoundingBox();
  return { object, bounds: geometry.boundingBox, label: geometry.index || object.isMesh ?
    'PLY · полигональная модель' : 'PLY · облако точек' };
}

export function bindModelViewer() {
  const host = document.getElementById('model-canvas');
  const status = document.getElementById('model-status');
  const fitButton = document.getElementById('model-fit');
  const closeButton = document.getElementById('model-close');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true });
  } catch {
    throw Error('Для просмотра модели нужен WebGL 2.');
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.domElement.tabIndex = 0;
  renderer.domElement.setAttribute('aria-label', 'Камера 3D. Стрелки перемещают вид.');
  host.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0xa0adbc, 2));
  const light = new THREE.DirectionalLight(0xffffff, 2);
  light.position.set(2, 4, 3);
  scene.add(light);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.listenToKeyEvents(renderer.domElement);
  let spark;
  let model;
  let request;
  let radius = 1;
  const materialBackground = () => {
    const panel = getComputedStyle(host).getPropertyValue('--ui-panel').trim();
    scene.background = new THREE.Color(panel);
  };
  materialBackground();
  new MutationObserver(materialBackground).observe(document.documentElement, {
    attributes: true, attributeFilter: ['style', 'data-light'],
  });

  let visible = false;
  new ResizeObserver(() => {
    const { clientWidth, clientHeight } = host;
    visible = clientWidth > 0 && clientHeight > 0;
    if (!visible) return;
    renderer.setSize(clientWidth, clientHeight, false);
    camera.aspect = clientWidth / clientHeight;
    camera.updateProjectionMatrix();
  }).observe(host);

  function announce(text, state) {
    status.textContent = text;
    status.dataset.state = state;
  }

  function fit() {
    const halfY = THREE.MathUtils.degToRad(camera.fov / 2);
    const minAngle = Math.min(halfY, Math.atan(Math.tan(halfY) * camera.aspect));
    const distance = radius / Math.sin(minAngle) * 1.12;
    camera.near = Math.max(radius / 1000, 0.00001);
    camera.far = distance + radius * 100;
    camera.updateProjectionMatrix();
    controls.target.set(0, 0, 0);
    camera.position.set(1, 0.65, 1.25).normalize().multiplyScalar(distance);
    controls.maxDistance = camera.far * 0.75;
    controls.update();
  }
  fitButton.addEventListener('click', fit);
  closeButton.addEventListener('click', () => {
    request?.abort();
    request = undefined;
    if (model) dispose(model);
    model = undefined;
    fitButton.disabled = true;
    closeButton.disabled = true;
    announce('PLY, отдельный OSGB, SPZ или папка Viewfinder.', '');
  });

  renderer.setAnimationLoop(() => {
    if (!visible) return;
    controls.update();
    try {
      renderer.render(scene, camera);
    } catch (error) {
      renderer.setAnimationLoop(null);
      announce('Ошибка WebGL. Перезагрузите страницу для восстановления просмотра.', 'failed');
      console.error(error);
    }
  });

  return {
    async load(url, payload) {
      request?.abort();
      const pending = new AbortController();
      request = pending;
      closeButton.disabled = false;
      announce(payload?.path.trim().toLowerCase().endsWith('.osgb') ? 'Преобразование OSGB…' : 'Загрузка модели…', 'running');
      let next;
      try {
        const response = await fetch(url, {
          signal: pending.signal,
          ...(payload && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
        });
        if (!response.ok) throw Error((await response.json()).error || 'Не удалось загрузить модель');
        const bytes = await response.arrayBuffer();
        next = await decodeModel(bytes, response.headers.get('Content-Type'));
        if (pending.signal.aborted) {
          dispose(next.object);
          return;
        }
        if (next.bounds.isEmpty() || !next.bounds.min.toArray().concat(next.bounds.max.toArray()).every(Number.isFinite)) {
          throw Error('В файле нет отображаемой геометрии');
        }
        if (next.splats && !spark) {
          spark = new SparkRenderer({ renderer, enableLod: false });
          scene.add(spark);
        }
        if (model) dispose(model);
        model = next.object;
        model.position.sub(next.bounds.getCenter(new THREE.Vector3()));
        radius = Math.max(next.bounds.getSize(new THREE.Vector3()).length() / 2, 0.0001);
        scene.add(model);
        fit();
        fitButton.disabled = false;
        const name = payload?.path.trim().split(/[\\/]/).at(-1) || 'output.ply';
        announce(name + ' · ' + next.label, 'done');
      } catch (error) {
        if (next?.object && next.object !== model) dispose(next.object);
        if (!pending.signal.aborted) {
          closeButton.disabled = !model;
          announce(error.message, 'failed');
        }
      }
    },
  };
}

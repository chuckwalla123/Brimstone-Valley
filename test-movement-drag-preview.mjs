import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('./src/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const { transform } = require('esbuild');
const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'http://localhost' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { createRoot } = require('react-dom/client');
const { act } = React;
const source = await readFile(new URL('./src/movement.jsx', import.meta.url), 'utf8');
const compiled = await transform(source, { loader: 'jsx', format: 'esm' });
const reactUrl = pathToFileURL(require.resolve('react')).href;
const code = compiled.code.replace('from "react"', `from "${reactUrl}"`);
const { useMovement } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const hero = { name: 'Hero', image: 'hero.png' };
const moves = [];
let movement;
function Harness() {
  movement = useMovement({
    p1Board: [{ hero }, { hero: null }],
    serverMovementPhase: { sequence: ['p1'], index: 0 },
    onServerMove: (...args) => moves.push(args),
  });
  return null;
}

const root = createRoot(document.getElementById('root'));
await act(async () => root.render(React.createElement(Harness)));

const data = new Map();
let dragImage;
const dataTransfer = {
  setData: (type, value) => data.set(type, value),
  getData: (type) => data.get(type),
  setDragImage: (element, x, y) => {
    assert.equal(element.tagName, 'CANVAS');
    assert.equal(element.width, 1);
    assert.equal(element.height, 1);
    assert.equal(element.isConnected, true);
    assert.deepEqual([x, y], [0, 0]);
    dragImage = element;
  },
};

await act(async () => {
  movement.onDragStart({ dataTransfer, clientX: 120, clientY: 80 }, 'p1:0');
});
assert.ok(dragImage);
assert.deepEqual(movement.dragPreview, { hero, x: 120, y: 80 });
assert.equal(data.get('text/plain'), 'p1:0');
assert.equal(dataTransfer.effectAllowed, 'move');
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(dragImage.isConnected, false);

await act(async () => {
  window.dispatchEvent(new window.MouseEvent('dragover', { clientX: 150, clientY: 100 }));
});
assert.deepEqual(movement.dragPreview, { hero, x: 150, y: 100 });
await act(async () => {
  movement.onDrop({ dataTransfer, preventDefault() {} }, 'p1:1');
});
assert.equal(movement.dragPreview, null);
assert.deepEqual(moves, [['p1:0', 'p1:1']]);

dragImage = null;
await act(async () => {
  movement.onDragStart({ dataTransfer, clientX: 10, clientY: 20 }, 'p1:1');
});
assert.equal(dragImage, null);
assert.equal(movement.dragPreview, null);

await act(async () => {
  movement.onDragStart({ dataTransfer, clientX: 10, clientY: 20 }, 'p1:0');
  movement.onDragEnd();
});
assert.equal(movement.dragPreview, null);
await act(async () => root.unmount());
dom.window.close();
console.log('Movement drag preview tests passed');

# Page hooks

A page can expose an object named `window.__cdphone` to tell cdphone when it is ready and what state it is in. The
object is optional, and so is each of its functions: cdphone works with any page, and uses the hooks it finds.

This is version 1 of the contract:

```ts
window.__cdphone = {
  ready: Promise<void>,
  diagnostics?(): Promise<object>,
  renderState?(name: string, params: object): Promise<void>,
  setShader?(scene: string, source: string): Promise<object>,
};
```

The functions are methods of the object, so they can use `this`.

## ready

A promise that resolves once the page can be used: assets loaded, shaders compiled, first frame drawn.

`cdphone open <url> --wait` waits for the load event of the page, then for this promise. If the promise rejects, the
command fails with `page_exception` and the message of the error. If it does not settle in time, the command fails
with `timeout`.

Set `window.__cdphone` before the load event, from a script of the page. If the object does not exist at that moment,
`--wait` considers that there is nothing to wait for.

## diagnostics

Returns what is worth knowing about the state of the page, as JSON data: the quality level it chose, the size of its
buffers, the errors of its shaders. `cdphone info` calls it and gives the answer in `diagnostics`, or `null` if the
page has no such function.

If the function throws, or if its promise rejects, `cdphone info` fails with `page_exception` and the message of the
error.

## renderState

Draws the state `name` of a scene with the given parameters, and resolves once the frame is complete. The page decides
which names and parameters exist.

cdphone does not call this function yet.

## setShader

Replaces the fragment shader of `scene` with `source`, and resolves with the outcome of the compilation.

cdphone does not call this function yet.

## Example

```html
<canvas id="view"></canvas>
<script type="module">
  const gl = document.getElementById('view').getContext('webgl2');

  async function start() {
    const image = await loadTexture('sea.png');
    drawScene(gl, image);
  }

  window.__cdphone = {
    ready: start(),
    async diagnostics() {
      return {
        contextLost: gl.isContextLost(),
        drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      };
    },
  };
</script>
```

`loadTexture` and `drawScene` stand for the code of the page.

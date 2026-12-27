export const meta = {
  name: 'core.page-info',
  description: 'Describes the browser, the screen and the WebGL support that the page gets.',
  params: {},
};

// The names are read from window, as a script of the page may have its own "screen".
export default async function run() {
  const { userAgent } = window.navigator;
  const { devicePixelRatio, innerWidth, innerHeight } = window;
  const { width, height } = window.screen;
  return {
    result: {
      userAgent,
      devicePixelRatio,
      screen: { width, height },
      viewport: { width: innerWidth, height: innerHeight },
      webgl2: describeContext('webgl2', describeWebgl2),
      webgl1: describeContext('webgl'),
      diagnostics: await window.__cdphone?.diagnostics?.() ?? null,
    },
  };
}

function describeContext(type, describe) {
  // In an SVG document, createElement would not give a canvas.
  const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
  const gl = canvas.getContext(type);
  if (!gl) return { supported: false };
  try {
    return { supported: true, ...describe?.(gl) };
  } finally {
    // A browser allows few contexts at once, and takes away the oldest one, which may be that of the page.
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function describeWebgl2(gl) {
  const unmasked = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    vendor: gl.getParameter(gl.VENDOR),
    renderer: gl.getParameter(gl.RENDERER),
    unmaskedVendor: unmasked && gl.getParameter(unmasked.UNMASKED_VENDOR_WEBGL),
    unmaskedRenderer: unmasked && gl.getParameter(unmasked.UNMASKED_RENDERER_WEBGL),
    version: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    extensions: gl.getSupportedExtensions(),
    precision: {
      vertex: describePrecision(gl, gl.VERTEX_SHADER),
      fragment: describePrecision(gl, gl.FRAGMENT_SHADER),
    },
  };
}

function describePrecision(gl, shaderType) {
  const read = (floatType) => {
    const { rangeMin, rangeMax, precision } = gl.getShaderPrecisionFormat(shaderType, floatType);
    return { rangeMin, rangeMax, precision };
  };
  return { highp: read(gl.HIGH_FLOAT), mediump: read(gl.MEDIUM_FLOAT) };
}

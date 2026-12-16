/// <reference lib="dom" />
/**
 * The capture helper, served at `/_/shot.js`. It marks the page as capture-ready for the shell and
 * does nothing else yet: the capture pipeline lands with the artifact routes.
 */
Object.defineProperty(window, "pressbedShot", {
  value: Object.freeze({ ready: true }),
  enumerable: false,
  configurable: false,
});

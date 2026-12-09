/**
 * Makes the Geolocation API always report "permission denied", so a site
 * cannot read a real location that contradicts the proxy exit. Runs in the
 * content-script sandbox and patches the page through Firefox's Xray wrappers
 * (exportFunction / cloneInto) at document_start.
 */
declare function exportFunction<T extends Function>(fn: T, target: object, opts?: { defineAs?: string }): T;
declare function cloneInto<T>(obj: T, target: object, opts?: { cloneFunctions?: boolean }): T;

(() => {
  const page = (window as unknown as { wrappedJSObject: Window & typeof globalThis }).wrappedJSObject;
  const proto = page?.Geolocation?.prototype;
  if (!proto) return;

  const denied = () =>
    cloneInto({ code: 1, message: "User denied Geolocation", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }, page);

  const fail = (error: unknown) => {
    if (typeof error === "function") {
      // Asynchronous, as the real API is
      page.setTimeout(
        exportFunction(() => {
          try {
            (error as (e: unknown) => void)(denied());
          } catch {
            /* page callback threw */
          }
        }, page),
        0,
      );
    }
  };

  exportFunction(function (_success: unknown, error?: unknown) {
    fail(error);
  }, proto, { defineAs: "getCurrentPosition" });
  exportFunction(function (_success: unknown, error?: unknown) {
    fail(error);
    return 0;
  }, proto, { defineAs: "watchPosition" });
  exportFunction(function () {}, proto, { defineAs: "clearWatch" });
})();

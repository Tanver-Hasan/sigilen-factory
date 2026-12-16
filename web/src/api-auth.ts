const TOKEN_KEY = "sigilen-factory.apiToken";
const API_PATH = /^\/(?:api|agents)\//;

/**
 * Send the optional FACTORY_API_TOKEN as a bearer token on same-origin /api and /agents calls.
 * The token is requested once, on the first 401, and kept in localStorage. A header (not a
 * cookie) keeps the API immune to cross-site request forgery.
 */
export function installApiAuth() {
  const nativeFetch = window.fetch.bind(window);
  let declined = false;

  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !API_PATH.test(url.pathname)) {
      return nativeFetch(input, init);
    }
    const send = (token: string | null) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (token) headers.set("authorization", `Bearer ${token}`);
      return nativeFetch(input, { ...init, headers });
    };

    const usedToken = localStorage.getItem(TOKEN_KEY);
    const res = await send(usedToken);
    if (res.status !== 401) return res;

    // Another request may already have stored a fresh token while this one was in flight.
    const stored = localStorage.getItem(TOKEN_KEY);
    if (stored && stored !== usedToken) return send(stored);
    if (declined) return res;
    const entered = window.prompt("This factory requires its API token (FACTORY_API_TOKEN):")?.trim();
    if (!entered) {
      declined = true;
      return res;
    }
    localStorage.setItem(TOKEN_KEY, entered);
    return send(entered);
  };
}

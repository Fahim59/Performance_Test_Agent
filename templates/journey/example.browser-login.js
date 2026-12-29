// REFERENCE ONLY - shows the shape of a browser sign-in. Not a real journey.
// The journey-preparation agent writes journeys/<name>/browser-login.js in this shape, only for driver: k6_browser.
// A human reads and approves it: npm run perf -- approve-browser-login <journey> --by <name> --project <project>
//
// The k6 browser users do not have your signed-in session. Each user calls login() once, before its first journey.
// - request(method, url, body, headers) sends one API request and returns { status, json, cookies }. Any answer other
//   than 2xx ends the sign-in; 400, 401, 403, 423 and 429 also end all browser users, so an account is not locked.
// - env has BASE_URL, the environment's variables and the names in required_env_vars. Never write a secret here.
// - Return what a signed-in page holds: { localStorage, sessionStorage, cookies }, names with text values.
//   A journey without a sign-in: export const login = () => ({});
export function login({ request, env }) {
  const r = request('POST', `${env.BASE_URL}/api/login`, { username: env.PERF_USER, password: env.PERF_PASSWORD });
  return { localStorage: { access_token: r.json.token } };
}

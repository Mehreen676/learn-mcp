/**
 * The two small web pages the OAuth flow needs.
 *
 * Better Auth's MCP plugin is configured with `loginPage: "/sign-in"`
 * and `consentPage: "/consent"`, so when Claude or ChatGPT sends a user
 * to authorize, the Worker must serve a real sign-in page and a real
 * consent page at those paths. These are deliberately minimal,
 * dependency-free HTML pages: they talk to Better Auth's own endpoints
 * (`/api/auth/sign-in/email`, `/api/auth/sign-up/email`,
 * `/api/auth/oauth2/consent`, `/api/auth/oauth2/continue`) and let
 * Better Auth do every security-sensitive step. A production client
 * deployment would brand these pages; the flow would stay the same.
 */

const pageShell = (title: string, body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} — Learn MCP Step 04</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 26rem; padding: 0 1rem; line-height: 1.5; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input { width: 100%; padding: 0.5rem; margin-top: 0.25rem; box-sizing: border-box; }
  button { margin-top: 1.25rem; padding: 0.6rem 1.2rem; font-size: 1rem; cursor: pointer; }
  .card { border: 1px solid #ccc; border-radius: 0.75rem; padding: 1rem 1.25rem; margin-top: 1.5rem; }
  #message { margin-top: 1rem; white-space: pre-wrap; }
</style>
</head>
<body>
${body}
</body>
</html>`;

export const signInPageHtml = pageShell(
	"Sign in",
	`<h1>Sign in to Stockroom Notes</h1>
<p>An AI app (for example Claude or ChatGPT) sent you here to connect
your Stockroom notes server. Sign in — or create your account — and the
app will be connected as you, so it only ever sees your own notes.</p>

<div class="card">
  <h2>Sign in</h2>
  <form id="signin-form">
    <label>Email <input name="email" type="email" required autocomplete="email" /></label>
    <label>Password <input name="password" type="password" required autocomplete="current-password" /></label>
    <button type="submit">Sign in</button>
  </form>
</div>

<div class="card">
  <h2>New here? Create your account</h2>
  <p>Your account comes with your own personal company, and you are its
  admin. Notes you save belong to you inside that company.</p>
  <form id="signup-form">
    <label>Name <input name="name" type="text" required autocomplete="name" /></label>
    <label>Email <input name="email" type="email" required autocomplete="email" /></label>
    <label>Password <input name="password" type="password" required minlength="8" autocomplete="new-password" /></label>
    <button type="submit">Create account</button>
  </form>
</div>

<p id="message" role="status"></p>
<script>
  const message = document.getElementById("message");
  async function resumeOAuthFlow() {
    // We arrived here in the middle of an OAuth authorization: resume
    // it now that a session exists, and follow wherever Better Auth
    // sends us next (usually the consent page, then back to the app).
    const oauthQuery = window.location.search.replace(/^\\?/, "");
    if (oauthQuery) {
      try {
        const res = await fetch("/api/auth/oauth2/continue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
        });
        const data = await res.json().catch(() => null);
        if (data && data.url) { window.location.href = data.url; return; }
      } catch (e) { /* fall through to the direct authorize retry */ }
      window.location.href = "/api/auth/oauth2/authorize?" + oauthQuery;
      return;
    }
    message.textContent = "You are signed in. You can close this tab and return to your AI app.";
  }
  async function submit(path, payload, form) {
    message.textContent = "Working…";
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      message.textContent = "That did not work: " + ((data && data.message) || res.statusText) +
        ". Check the details and try again.";
      return;
    }
    await resumeOAuthFlow();
  }
  document.getElementById("signin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    submit("/api/auth/sign-in/email", { email: form.get("email"), password: form.get("password") }, event.target);
  });
  document.getElementById("signup-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    submit("/api/auth/sign-up/email", { name: form.get("name"), email: form.get("email"), password: form.get("password") }, event.target);
  });
</script>`,
);

export const consentPageHtml = pageShell(
	"Connect your account",
	`<h1>Connect your Stockroom account?</h1>
<p id="details">An AI app is asking to connect to your Stockroom notes
server as you. It will be able to use the notes tools (save, list, read
and delete your notes) — always only your own notes, inside your
company.</p>
<button id="accept" type="button">Allow</button>
<button id="deny" type="button">Deny</button>
<p id="message" role="status"></p>
<script>
  const message = document.getElementById("message");
  const params = new URLSearchParams(window.location.search);
  const clientId = params.get("client_id");
  const scope = params.get("scope");
  if (clientId || scope) {
    document.getElementById("details").textContent =
      "The app identifying itself as " + (clientId || "an MCP client") +
      " is asking to connect to your Stockroom notes server as you" +
      (scope ? ", with these permissions: " + scope : "") +
      ". It will only ever see your own notes, inside your company.";
  }
  async function decide(accept) {
    message.textContent = "Working…";
    const res = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accept: accept, oauth_query: window.location.search.replace(/^\\?/, "") }),
    });
    const data = await res.json().catch(() => null);
    if (data && data.url) { window.location.href = data.url; return; }
    message.textContent = "Something went wrong (" + res.status + "). You can close this tab and try connecting again from your AI app.";
  }
  document.getElementById("accept").addEventListener("click", () => decide(true));
  document.getElementById("deny").addEventListener("click", () => decide(false));
</script>`,
);

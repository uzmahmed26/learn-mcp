// Minimal HTML pages for the OAuth flow. They contain no server-side
// interpolation of user data; everything dynamic is rendered with textContent
// in the browser, so there is nothing to HTML-inject.
//
const style = `
body{font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem}
input,button{display:block;width:100%;box-sizing:border-box;margin:.5rem 0;padding:.6rem;font-size:1rem}
#msg{color:#b00020;min-height:1.5rem}`;

const sharedScript = `
const oauthQuery = location.search.slice(1);
const msg = (t) => { document.getElementById("msg").textContent = t; };
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.message || "Request failed (" + r.status + ")");
  return data;
}
function follow(data) {
  const url = data && (data.url || data.redirect_uri);
  if (url) { location.href = url; return true; }
  return false;
}`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${style}</style></head>
<body><h1>${title}</h1>${body}<p id="msg" role="alert"></p>
<script>${sharedScript}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in to Stockroom",
    `<form id="f"><input id="name" placeholder="Name (new accounts)" autocomplete="name">
<input id="email" type="email" placeholder="Email" autocomplete="email" required>
<input id="password" type="password" placeholder="Password (8+ characters)" autocomplete="current-password" required>
<button type="submit" value="sign-in">Sign in</button>
<button type="submit" value="sign-up">Create account</button></form>`,
    `document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const mode = (e.submitter && e.submitter.value) || "sign-in";
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  const name = document.getElementById("name").value || email;
  try {
    const data = mode === "sign-up"
      ? await post("/api/auth/sign-up/email", { email, password, name, oauth_query: oauthQuery })
      : await post("/api/auth/sign-in/email", { email, password, oauth_query: oauthQuery });
    if (follow(data)) return;
    if (mode === "sign-up") {
      const continuation = await post("/api/auth/oauth2/continue", {
        created: true,
        oauth_query: oauthQuery,
      });
      if (!follow(continuation)) msg("Could not continue the connection.");
      return;
    }
    location.href = "/select-company?" + oauthQuery;
  } catch (err) { msg(err.message); }
});`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<p>This connection will only see sales data and members of the company you pick.</p><div id="list"></div>`,
    `(async () => {
  try {
    const r = await fetch("/api/auth/organization/list", { credentials: "include" });
    if (!r.ok) { location.href = "/sign-in?" + oauthQuery; return; }
    const orgs = await r.json();
    const list = document.getElementById("list");
    if (!Array.isArray(orgs) || orgs.length === 0) {
      msg("No company found for this account.");
      return;
    }
    for (const org of orgs) {
      const b = document.createElement("button");
      b.textContent = org.name;
      b.addEventListener("click", async () => {
        try {
          await post("/api/auth/organization/set-active", { organizationId: org.id });
          const data = await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: oauthQuery });
          if (!follow(data)) msg("Could not continue the connection.");
        } catch (err) { msg(err.message); }
      });
      list.appendChild(b);
    }
  } catch (err) { msg(err.message); }
})();`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow Stockroom access",
    `<p id="client"></p><p id="scopes"></p>
<button id="accept" type="button">Allow</button>
<button id="deny" type="button">Deny</button>`,
    `const params = new URLSearchParams(oauthQuery);
document.getElementById("client").textContent = "Client: " + (params.get("client_id") || "unknown");
document.getElementById("scopes").textContent = "Requested access: " + (params.get("scope") || "no scopes listed");
async function decide(accept) {
  try {
    const data = await post("/api/auth/oauth2/consent", { accept, oauth_query: oauthQuery });
    if (!follow(data)) msg("Could not continue the connection.");
  } catch (err) { msg(err.message); }
}
document.getElementById("accept").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));`,
  );
}

import panel from "./panel.html";
export default {
  async fetch(request, env, ctx) {
    const { pathname, searchParams } = new URL(request.url);
    const db = env.DB;
    const kv = env.KV_CONNECTIONS;
const settings = await db
  .prepare("SELECT admin_user, admin_pass FROM settings WHERE id = 1")
  .first();

const ADMIN_USER = settings?.admin_user || "admin";
const ADMIN_PASS = settings?.admin_pass || "SecretPassword123";

    // ==========================================
    // CRITICAL SECURITY PARAMETERS
    // Change these values to secure your admin panel
    // ==========================================

    const hostUrl = new URL(request.url).origin;

    // Helper logic to check if a user record has expired
const isAccountExpired = (expDateStr) => {
  if (!expDateStr || expDateStr === "Never") return false;

  // Force end-of-day expiry
  const expiry = new Date(expDateStr + "T23:59:59");

  if (isNaN(expiry.getTime())) return false;

  return Date.now() > expiry.getTime();
};

    // 1. PUBLIC ENDPOINTS (Exempt from Admin Login Challenge)
    if (pathname === "/proxy") {
      const streamUrl = searchParams.get("url");
      const user = searchParams.get("user");
      const pass = searchParams.get("pass");

      if (!streamUrl) return new Response("Missing Stream URL", { status: 400 });
      if (!user || !pass) return new Response("Missing Credentials", { status: 401 });

      const userCheck = await db.prepare("SELECT * FROM users WHERE username = ? AND password = ? AND status = 'active'").bind(user, pass).first();
      if (!userCheck) return new Response("Unauthorized Line", { status: 401 });

      if (isAccountExpired(userCheck.exp_date)) {
        return new Response("Subscription Expired. Access Denied.", {
          status: 403,
          headers: { "Access-Control-Allow-Origin": "*" }
        });
      }

      const maxAllowed = parseInt(userCheck.max_connections) || 1;
      const kvKey = `active_conn:${user}`;
      let currentConns = 0;

      if (kv) {
        const stored = await kv.get(kvKey);
        currentConns = stored ? parseInt(stored) : 0;
        if (currentConns >= maxAllowed) {
          return new Response(`Connection Limit Reached (${currentConns}/${maxAllowed}). Close existing stream first.`, {
            status: 403,
            headers: { "Access-Control-Allow-Origin": "*" }
          });
        }
        await kv.put(kvKey, (currentConns + 1).toString(), { expirationTtl: 14400 });
      }

      try {
        const customUA = searchParams.get("ua");
const customReferer = searchParams.get("referer");

const proxyHeaders = {};

if (customUA) {
  proxyHeaders["User-Agent"] = customUA;
}

if (customReferer) {
  proxyHeaders["Referer"] = customReferer;
}

const response = await fetch(streamUrl, {
  headers: proxyHeaders
});
        const newHeaders = new Headers(response.headers);
        newHeaders.set("Access-Control-Allow-Origin", "*");

        const originalBody = response.body;
        const transformStream = new TransformStream({
          flush(controller) {
            if (kv) {
              ctx.waitUntil((async () => {
                const freshCount = await kv.get(kvKey);
                const currentVal = freshCount ? parseInt(freshCount) : 1;
                await kv.put(kvKey, Math.max(0, currentVal - 1).toString(), { expirationTtl: 14400 });
              })());
            }
          }
        });

        const modifiedBody = originalBody.pipeThrough(transformStream);
        return new Response(modifiedBody, { status: response.status, headers: newHeaders });

      } catch (e) {
        if (kv) {
          const freshCount = await kv.get(kvKey);
          const currentVal = freshCount ? parseInt(freshCount) : 1;
          await kv.put(kvKey, Math.max(0, currentVal - 1).toString(), { expirationTtl: 14400 });
        }
        return new Response("Proxy Playback Error: " + e.message, { status: 500 });
      }
    }

    if (pathname === "/get_playlist") {
      const user = searchParams.get("user");
      const pass = searchParams.get("pass");
      const proxyId = searchParams.get("proxy");

      const userCheck = await db.prepare("SELECT * FROM users WHERE username = ? AND password = ? AND status = 'active'").bind(user, pass).first();
      if (!userCheck) return new Response("Unauthorized Account", { status: 401 });

      if (isAccountExpired(userCheck.exp_date)) {
        return new Response("Subscription Expired. Playlist generation locked.", { status: 403 });
      }

      let baseProxyString = "";
      let isBuiltIn = false;
      let isNoProxy = false;

      // Check selector flags
      if (proxyId === 'none') {
        isNoProxy = true; // Use the raw target URL directly without changes
      } else if (proxyId === 'default' || !proxyId) {
        baseProxyString = `${hostUrl}/proxy?user=${encodeURIComponent(user)}&pass=${encodeURIComponent(pass)}&url=`;
        isBuiltIn = true;
      } else {
        const proxy = await db.prepare("SELECT url FROM proxies WHERE id = ?").bind(proxyId).first();
        if (proxy) baseProxyString = proxy.url;
      }

      const streams = await db.prepare("SELECT * FROM streams").all();
      const EPG_URL = "https://epgshare01.online/epgshare01/epg_ripper_ALL_SOURCES1.xml.gz";
      let m3u = `#EXTM3U url-tvg="${EPG_URL}"\n`;

      for (const stream of streams.results) {
        let targetUrl = stream.url;
        
        // Only apply proxy rules if bypass flag 'isNoProxy' is false
        if (!isNoProxy) {
if (isBuiltIn) {
  targetUrl = `${baseProxyString}${stream.url}`;
} else if (baseProxyString) {
  let computedProxy = baseProxyString
    .replace(/{user}/g, encodeURIComponent(user))
    .replace(/{pass}/g, encodeURIComponent(pass));

  // remove URL encoding from stream URL
  targetUrl = `${computedProxy}${stream.url}`;
}
        }
        
        let category = stream.category || "";
let logo = "";

if (category.includes("|")) {
  const parts = category.split("|");
  category = parts[0];
  logo = parts[1] || "";
}

const logoTag = logo ? `tvg-logo="${logo}"` : "";

m3u += `#EXTINF:-1 tvg-name="${stream.name}" ${logoTag} group-title="${category}",${stream.name}\n${targetUrl}\n`;
      }

      return new Response(m3u, {
        headers: {
          "Content-Type": "application/mpegurl",
          "Content-Disposition": `attachment; filename="${user}_playlist.m3u"`,
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

// ==========================================
// 2. CUSTOM LOGIN PAGE AUTH SYSTEM
// ==========================================

const COOKIE_NAME = "tfms_admin_session";

// Parse cookies
function getCookies(req) {
  const cookieHeader = req.headers.get("Cookie") || "";
  return Object.fromEntries(
    cookieHeader.split(";").map(c => {
      const parts = c.trim().split("=");
      return [parts[0], parts[1]];
    })
  );
}

const cookies = getCookies(request);

// LOGIN PAGE
if (pathname === "/login" && request.method === "GET") {

  return new Response(`
<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>TFMS Admin Login</title>

<style>
body{
  margin:0;
  font-family:system-ui;
  background:#0f172a;
  display:flex;
  justify-content:center;
  align-items:center;
  height:100vh;
}

.login-box{
  width:350px;
  background:#1e293b;
  padding:30px;
  border-radius:12px;
  box-shadow:0 10px 30px rgba(0,0,0,.4);
}

h1{
  color:white;
  margin-top:0;
  margin-bottom:20px;
  text-align:center;
}

input{
  width:100%;
  padding:12px;
  margin-bottom:15px;
  border:none;
  border-radius:8px;
  background:#334155;
  color:white;
  box-sizing:border-box;
}

button{
  width:100%;
  padding:12px;
  border:none;
  border-radius:8px;
  background:#2563eb;
  color:white;
  font-weight:bold;
  cursor:pointer;
}

button:hover{
  background:#1d4ed8;
}

.error{
  color:#f87171;
  text-align:center;
  margin-bottom:15px;
}
</style>
</head>

<body>

<div class="login-box">

<h1>TFMS IPTV</h1>

${
  searchParams.get("error")
    ? `<div class="error">Invalid login</div>`
    : ""
}

<form method="POST" action="/login">

<input
  type="text"
  name="username"
  placeholder="Username"
  required
>

<input
  type="password"
  name="password"
  placeholder="Password"
  required
>

<button type="submit">
  Login
</button>

</form>

</div>

</body>
</html>
`, {
    headers: {
      "Content-Type": "text/html"
    }
  });
}

// HANDLE LOGIN SUBMIT
if (pathname === "/login" && request.method === "POST") {

  const form = await request.formData();

  const username = form.get("username");
  const password = form.get("password");

  if (
    username === ADMIN_USER &&
    password === ADMIN_PASS
  ) {

    return new Response(null, {
      status: 302,
      headers: {
        "Location": "/",
        "Set-Cookie":
          `${COOKIE_NAME}=authorized; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`
      }
    });
  }

  return Response.redirect(`${hostUrl}/login?error=1`, 302);
}

// LOGOUT
if (pathname === "/logout") {
  return new Response(null, {
    status: 302,
    headers: {
      "Location": "/login",
      "Set-Cookie":
        `${COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`
    }
  });
}

// Protect admin routes
const publicRoutes = [
  "/proxy",
  "/get_playlist",
  "/login"
];

const isPublic =
  publicRoutes.some(route => pathname.startsWith(route));

if (!isPublic) {

  if (cookies[COOKIE_NAME] !== "authorized") {
    return Response.redirect(`${hostUrl}/login`, 302);
  }

}

    // ADMINISTRATIVE POST APIs ROUTERS
    if (request.method === "POST" && pathname.startsWith("/api/")) {
      const body = await request.json();

if (pathname === "/api/settings/save") {

  await db.prepare(`
    UPDATE settings
    SET admin_user = ?, admin_pass = ?
    WHERE id = 1
  `)
  .bind(body.admin_user, body.admin_pass)
  .run();

  return Response.json({ success: true });
}

if (pathname === "/api/comments/save") {
  const content = body.content || "";

  const exists = await db.prepare("SELECT id FROM comments WHERE id = 1").first();

  if (exists) {
    await db.prepare(
      "UPDATE comments SET content = ?, updated_at = ? WHERE id = 1"
    ).bind(content, new Date().toISOString()).run();
  } else {
    await db.prepare(
      "INSERT INTO comments (id, content, updated_at) VALUES (1, ?, ?)"
    ).bind(content, new Date().toISOString()).run();
  }

  return Response.json({ success: true });
}

      if (pathname === "/api/users/add") {
        await db.prepare("INSERT INTO users (username, password, exp_date, max_connections) VALUES (?, ?, ?, ?)")
          .bind(body.username, body.password, body.exp_date || "Never", parseInt(body.max_connections) || 1).run();
        return Response.json({ success: true });
      }

      if (pathname === "/api/users/edit") {
        await db.prepare("UPDATE users SET password = ?, status = ?, exp_date = ?, max_connections = ? WHERE id = ?")
          .bind(body.password, body.status, body.exp_date, parseInt(body.max_connections) || 1, body.id).run();
        return Response.json({ success: true });
      }

      if (pathname === "/api/users/delete") {
        await db.prepare("DELETE FROM users WHERE id = ?").bind(body.id).run();
        return Response.json({ success: true });
      }

      if (pathname === "/api/streams/add") {
        await db.prepare("INSERT INTO streams (name, url, category) VALUES (?, ?, ?)")
          .bind(body.name, body.url, body.category || "Live").run();
        return Response.json({ success: true });
      }

if (pathname === "/api/backup/sql_import") {
  const sql = body.sql;

  if (!sql || typeof sql !== "string") {
    return Response.json({ error: "Invalid SQL input" }, { status: 400 });
  }

  // remove transaction wrappers (D1 doesn't need them)
  const cleaned = sql
    .replace(/BEGIN TRANSACTION;?/gi, "")
    .replace(/COMMIT;?/gi, "");

  // split safely (better than naive ;)
  const statements = cleaned
    .split(";\n")
    .map(s => s.trim())
    .filter(Boolean);

  const errors = [];
  let successCount = 0;

  for (const stmt of statements) {
    try {
      await db.prepare(stmt).run();
      successCount++;
    } catch (e) {
      errors.push({
        statement: stmt.slice(0, 120),
        error: e.message
      });
    }
  }

  return Response.json({
    success: true,
    executed: successCount,
    failed: errors.length,
    errors
  });
}

if (pathname === "/api/backup/sql") {
  const users = await db.prepare("SELECT * FROM users").all();
  const streams = await db.prepare("SELECT * FROM streams").all();
  const proxies = await db.prepare("SELECT * FROM proxies").all();

  const esc = (v) =>
    String(v ?? "").replace(/'/g, "''");

  let sql = "-- TFMS IPTV Backup\nBEGIN TRANSACTION;\n\n";

  for (const u of users.results) {
    sql += `INSERT INTO users (id, username, password, status, exp_date, max_connections) VALUES (` +
      `${u.id}, '${esc(u.username)}', '${esc(u.password)}', '${esc(u.status)}', '${esc(u.exp_date)}', ${u.max_connections || 1});\n`;
  }

  sql += "\n";

  for (const s of streams.results) {
    sql += `INSERT INTO streams (id, name, url, category) VALUES (` +
      `${s.id}, '${esc(s.name)}', '${esc(s.url)}', '${esc(s.category)}');\n`;
  }

  sql += "\n";

  for (const p of proxies.results) {
    sql += `INSERT INTO proxies (id, name, url) VALUES (` +
      `${p.id}, '${esc(p.name)}', '${esc(p.url)}');\n`;
  }

  sql += "\nCOMMIT;";

  return new Response(sql, {
    headers: {
      "Content-Type": "text/plain",
      "Content-Disposition": `attachment; filename="tfms_backup.sql"`,
      "Access-Control-Allow-Origin": "*"
    }
  });
}

if (pathname === "/api/streams/mass_import") {
  const lines = body.m3u.split("\n");

  const forcedCategory = body.category?.trim(); // NEW

  let currentname = "unknown stream";
  let currentcategory = forcedCategory || "imported";

  for (let line of lines) {
    line = line.trim();
    
if (line.toLowerCase().startsWith("#extinf:")) {
  const namematch = line.match(/,(.*)$/);
  if (namematch) currentname = namematch[1].trim();

  const catmatch = line.match(/group-title="([^"]+)"/);

  // Priority:
  // 1. forced dropdown category
  // 2. group-title from M3U
  // 3. fallback
  if (!forcedCategory) {
    currentcategory = catmatch
      ? catmatch[1].trim()
      : "imported";
  } else {
    currentcategory = forcedCategory;
  }
}
      else if (line.toLowerCase().startsWith("http")) {
      // This now inserts clean strings
      await db.prepare("insert into streams (name, url, category) values (?, ?, ?)")
        .bind(currentname, line, currentcategory).run();
        
      // Optional: Reset defaults for the next stream iteration
      currentname = "unknown stream";
      currentcategory = "imported";
    }
  }
  return Response.json({ success: true });
}

      if (pathname === "/api/streams/edit") {
        await db.prepare("UPDATE streams SET name = ?, url = ?, category = ? WHERE id = ?")
          .bind(body.name, body.url, body.category, body.id).run();
        return Response.json({ success: true });
      }

      if (pathname === "/api/streams/delete") {
        await db.prepare("DELETE FROM streams WHERE id = ?").bind(body.id).run();
        return Response.json({ success: true });
      }

      if (pathname === "/api/streams/mass_delete") {
        if (body.scope === "all") {
          await db.prepare("DELETE FROM streams").run();
        } else if (body.scope === "category" && body.category) {
          await db.prepare("DELETE FROM streams WHERE category = ?").bind(body.category).run();
        }
        return Response.json({ success: true });
      }

      if (pathname === "/api/proxies/add") {
        await db.prepare("INSERT INTO proxies (name, url) VALUES (?, ?)")
          .bind(body.name, body.url).run();
        return Response.json({ success: true });
      }

      if (pathname === "/api/proxies/delete") {
        await db.prepare("DELETE FROM proxies WHERE id = ?").bind(body.id).run();
        return Response.json({ success: true });
      }
    }

    if (pathname === "/api/data") {
      const users = await db.prepare("SELECT * FROM users").all();
      const streams = await db.prepare("SELECT * FROM streams").all();
      const proxies = await db.prepare("SELECT * FROM proxies").all();
      const commentRow = await db.prepare("SELECT content FROM comments WHERE id = 1").first();
      const comment = commentRow?.content || "";
      const mappedUsers = await Promise.all(users.results.map(async (u) => {
        let activeNow = 0;
        if (kv) {
          const count = await kv.get(`active_conn:${u.username}`);
          activeNow = count ? parseInt(count) : 0;
        }
        const expired = isAccountExpired(u.exp_date);
        return { ...u, active_connections: activeNow, is_expired: expired };
      }));

const settingsData = await db
  .prepare("SELECT admin_user, admin_pass FROM settings WHERE id = 1")
  .first();

return Response.json({
  users: mappedUsers,
  streams: streams.results,
  proxies: proxies.results,
  comment,
  settings: settingsData
});
    }

    // DASHBOARD UI
    return new Response(panel, {
      headers: {
        "Content-Type": "text/html"
      }
    });
  }
};







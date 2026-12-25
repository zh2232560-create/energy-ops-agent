let auth = {
  mode: "demo",
  csrfToken: null,
};

export function configureAuth(next = {}) {
  auth = {
    mode: next.mode || auth.mode || "demo",
    csrfToken: next.csrfToken ?? auth.csrfToken ?? null,
  };
}

const authHeaders = (userId, { unsafe = false } = {}) => {
  if (auth.mode === "demo") {
    return userId ? { "x-user-id": userId } : {};
  }
  if (auth.mode === "local" && unsafe && auth.csrfToken) {
    return { "x-csrf-token": auth.csrfToken };
  }
  return {};
};

async function parse(response) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`服务端返回了无法解析的响应（HTTP ${response.status}）。`);
  }
  if (!response.ok || payload.ok === false) {
    const error = new Error(payload.error?.message || `请求失败（HTTP ${response.status}）`);
    error.code = payload.error?.code || "REQUEST_FAILED";
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

export async function apiGet(path, userId) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: authHeaders(userId),
  });
  return parse(response);
}

export async function apiPost(path, userId, body) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      ...authHeaders(userId, { unsafe: true }),
    },
    body: JSON.stringify(body),
  });
  return parse(response);
}

export async function apiLogin(username, password) {
  const response = await fetch("/api/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  return parse(response);
}

export async function apiLogout() {
  const response = await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      ...authHeaders(null, { unsafe: true }),
    },
    body: "{}",
  });
  return parse(response);
}


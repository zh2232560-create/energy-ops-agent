const identityHeaders = (userId) => ({
  "x-user-id": userId,
});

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
  const response = await fetch(path, { headers: identityHeaders(userId) });
  return parse(response);
}

export async function apiPost(path, userId, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...identityHeaders(userId) },
    body: JSON.stringify(body),
  });
  return parse(response);
}


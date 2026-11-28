export async function api<T>(url: string, body?: object): Promise<T> {
  const response = await fetch(`/api${url}`, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8", "X-Workshop": "1" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "请求失败。");
  return data;
}

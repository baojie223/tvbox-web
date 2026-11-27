export interface ApiError extends Error {
  action?: string;
  status?: number;
}

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new Error('无法连接放映室本地服务。');
  }
  const body = (await response.json()) as T & { error?: string; action?: string };
  if (!response.ok) {
    const error = new Error(body.error || `请求失败（HTTP ${response.status}）`) as ApiError;
    error.action = body.action;
    error.status = response.status;
    throw error;
  }
  return body;
}

export function sourceRequest<T>(
  path: string,
  query: Record<string, string | number | undefined>,
  options?: RequestInit,
): Promise<T> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return request<T>(`/api/${path}?${params}`, options);
}

export const byId = id => document.getElementById(id);

export async function request(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('无法连接放映室本地服务。');
  }
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || `请求失败（HTTP ${response.status}）`);
    error.action = body.action;
    error.status = response.status;
    throw error;
  }
  return body;
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function button(text, handler, selected, className) {
  const node = element('button', className, text);
  node.type = 'button';
  if (selected !== undefined) node.setAttribute('aria-pressed', selected);
  node.addEventListener('click', handler);
  return node;
}

export function setStatus(id, text, error = false) {
  const output = byId(id);
  output.textContent = text;
  output.classList.toggle('error', error);
}

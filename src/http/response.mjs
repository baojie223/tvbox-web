export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

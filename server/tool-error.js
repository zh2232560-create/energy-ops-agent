export class ToolError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

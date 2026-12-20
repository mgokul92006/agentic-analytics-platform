const { ZodError } = require("zod");

class HttpError extends Error {
  constructor(statusCode, detail, errorCode = null, headers = null) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
    this.statusCode = statusCode;
    this.detail = detail;
    this.errorCode = errorCode;
    this.headers = headers;
  }
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) {
    if (err.headers) {
      for (const [k, v] of Object.entries(err.headers)) {
        res.setHeader(k, v);
      }
    }
    const body = { detail: err.detail };
    if (err.errorCode) body.error_code = err.errorCode;
    return res.status(err.statusCode).json(body);
  }

  if (err instanceof ZodError) {
    const detail = err.errors.map((e) => ({
      loc: ["body", ...e.path],
      msg: e.message,
      type: e.code,
    }));
    return res.status(422).json({ detail });
  }

  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ detail: "Invalid JSON request body" });
  }

  console.error("[Unhandled Error]", err);
  return res.status(500).json({
    detail: "Internal server error",
    error_code: "INTERNAL_ERROR",
  });
}

module.exports = {
  HttpError,
  asyncHandler,
  errorHandler,
};

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

// Load .env from backend/ or workspace root
const backendEnv = path.resolve(__dirname, "../../.env");
const rootEnv = path.resolve(__dirname, "../../../.env");
if (fs.existsSync(backendEnv)) {
  dotenv.config({ path: backendEnv });
} else if (fs.existsSync(rootEnv)) {
  dotenv.config({ path: rootEnv });
} else {
  dotenv.config();
}

function parseBool(val, defaultVal = false) {
  if (val === undefined || val === null || val === "") return defaultVal;
  return String(val).toLowerCase() === "true" || String(val) === "1";
}

function parseIntVal(val, defaultVal) {
  const n = parseInt(val, 10);
  return Number.isNaN(n) ? defaultVal : n;
}

function parseCorsOrigins(val) {
  if (!val) return ["http://localhost:3000", "http://localhost:3001"];
  try {
    const parsed = JSON.parse(val);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Fallback comma-separated list
  }
  return String(val)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadSettings() {
  const settings = {
    APP_NAME: process.env.APP_NAME || "Agentic Analytics API",
    APP_VERSION: process.env.APP_VERSION || "1.0.0",
    PORT: parseIntVal(process.env.PORT, 8090),
    HOST: process.env.HOST || "0.0.0.0",
    DEBUG: parseBool(process.env.DEBUG, true),

    DATABASE_URL: process.env.DATABASE_URL || "sqlite://./data/agentic.db",
    REDIS_URL: process.env.REDIS_URL || "redis://localhost:6379/0",

    SECRET_KEY: process.env.SECRET_KEY || "",
    ALGORITHM: process.env.ALGORITHM || "HS256",
    ACCESS_TOKEN_EXPIRE_MINUTES: parseIntVal(process.env.ACCESS_TOKEN_EXPIRE_MINUTES, 60),
    REFRESH_TOKEN_EXPIRE_DAYS: parseIntVal(process.env.REFRESH_TOKEN_EXPIRE_DAYS, 30),

    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || "",
    CORS_ORIGINS: parseCorsOrigins(process.env.CORS_ORIGINS),

    SMTP_HOST: process.env.SMTP_HOST || "",
    SMTP_PORT: parseIntVal(process.env.SMTP_PORT, 1025),
    SMTP_USER: process.env.SMTP_USER || "",
    SMTP_PASSWORD: process.env.SMTP_PASSWORD || "",
    SMTP_FROM_EMAIL: process.env.SMTP_FROM_EMAIL || "noreply@agentic-analytics.com",
    SMTP_FROM_NAME: process.env.SMTP_FROM_NAME || "Agentic Analytics",
    APP_URL: process.env.APP_URL || "http://localhost:8090",
    FRONTEND_URL: process.env.FRONTEND_URL || "http://localhost:3000",

    LLM_PROVIDER: process.env.LLM_PROVIDER || "auto",
    LLM_USE_MOCK: parseBool(process.env.LLM_USE_MOCK, false),

    VLLM_API_URL: process.env.VLLM_API_URL || "http://localhost:11434/v1",
    VLLM_API_KEY: process.env.VLLM_API_KEY || "",
    LLM_MODEL: process.env.LLM_MODEL || "qwen2.5-coder:3b",

    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || "",
    OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    OPENROUTER_MODEL: process.env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct",
    OPENROUTER_SITE_URL: process.env.OPENROUTER_SITE_URL || "http://localhost:3000",
    OPENROUTER_APP_NAME: process.env.OPENROUTER_APP_NAME || "Data-Analyzer",

    GROK_API_KEY: process.env.GROK_API_KEY || "",
    XAI_API_KEY: process.env.XAI_API_KEY || "",
    GROK_BASE_URL: process.env.GROK_BASE_URL || "https://api.x.ai/v1",
    GROK_MODEL: process.env.GROK_MODEL || "grok-2-latest",

    GROQ_API_KEY: process.env.GROQ_API_KEY || "",
    GROQ_BASE_URL: process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
    GROQ_MODEL: process.env.GROQ_MODEL || "openai/gpt-oss-120b",

    LOCAL_PROXY_URL: process.env.LOCAL_PROXY_URL || "",
    LOCAL_PROXY_API_KEY: process.env.LOCAL_PROXY_API_KEY || "",
    LOCAL_PROXY_MODEL: process.env.LOCAL_PROXY_MODEL || "",

    OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    OPENAI_MODEL: process.env.OPENAI_MODEL || "gpt-4o-mini",

    MCP_API_KEY: process.env.MCP_API_KEY || "",
    MCP_ENABLED: parseBool(process.env.MCP_ENABLED, true),
    USE_MCP_TOOLS: parseBool(process.env.USE_MCP_TOOLS, false),
  };

  const knownWeak = new Set(["", "super-secret-key-change-in-production-abc123"]);
  if (knownWeak.has(settings.SECRET_KEY)) {
    throw new Error(
      "SECRET_KEY must be set to a strong random value in .env " +
        "(e.g. generated with `node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\"`)"
    );
  }
  if (!settings.ENCRYPTION_KEY) {
    throw new Error(
      "ENCRYPTION_KEY must be set in .env " +
        "(e.g. generated with `node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"`)"
    );
  }
  if (settings.MCP_ENABLED && !settings.MCP_API_KEY) {
    throw new Error("MCP_API_KEY must be set when MCP_ENABLED is true.");
  }

  return settings;
}

module.exports = {
  settings: loadSettings(),
  loadSettings,
};

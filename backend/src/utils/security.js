const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { settings } = require("../config/env");

function deriveAesKey() {
  const raw = settings.ENCRYPTION_KEY || "";
  try {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // Fallback to SHA-256 derivation
  }
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

const AES_PREFIX = "aes256gcm:";

function encryptSecret(value) {
  if (!value) return value;
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${AES_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

function decryptSecret(value) {
  if (!value) return value;
  if (typeof value !== "string" || !value.startsWith(AES_PREFIX)) {
    // Legacy plaintext value
    return value;
  }
  try {
    const rest = value.slice(AES_PREFIX.length);
    const [ivB64, tagB64, dataB64] = rest.split(":");
    const key = deriveAesKey();
    const iv = Buffer.from(ivB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    const data = Buffer.from(dataB64, "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return value;
  }
}

function getPasswordHash(password) {
  return bcrypt.hashSync(password, 10);
}

function verifyPassword(plainPassword, hashedPassword) {
  if (!plainPassword || !hashedPassword) return false;
  return bcrypt.compareSync(plainPassword, hashedPassword);
}

function createAccessToken(payload, expiresInSeconds = null) {
  const ttl = expiresInSeconds || settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60;
  return jwt.sign({ ...payload, type: "access" }, settings.SECRET_KEY, {
    algorithm: settings.ALGORITHM,
    expiresIn: ttl,
  });
}

function createRefreshToken(payload) {
  const ttl = settings.REFRESH_TOKEN_EXPIRE_DAYS * 86400;
  return jwt.sign({ ...payload, type: "refresh" }, settings.SECRET_KEY, {
    algorithm: settings.ALGORITHM,
    expiresIn: ttl,
  });
}

function decodeToken(token) {
  try {
    return jwt.verify(token, settings.SECRET_KEY, { algorithms: [settings.ALGORITHM] });
  } catch {
    return null;
  }
}

module.exports = {
  encryptSecret,
  decryptSecret,
  getPasswordHash,
  verifyPassword,
  createAccessToken,
  createRefreshToken,
  decodeToken,
};

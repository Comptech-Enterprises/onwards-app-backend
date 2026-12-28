const jwt = require("jsonwebtoken");
const { User } = require("../models");

// Logins last a year, so each request checks the account still exists and uses its
// current role. Cached briefly to avoid a database read per request.
const CACHE_MS = 30 * 1000;
const cache = new Map();

async function currentAccount(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.account;
  const user = await User.findOne({ id, is_active: { $ne: false } })
    .select("id username role name location designation -_id")
    .lean();
  cache.set(id, { at: Date.now(), account: user });
  return user;
}

function forgetUser(id) {
  cache.delete(id);
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "No token provided." });
  }

  let decoded;
  try {
    decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid or expired token." });
  }

  let account;
  try {
    account = await currentAccount(decoded.id);
  } catch (err) {
    // A database hiccup must not log people out.
    console.error("[AUTH] Account check failed:", err.message);
    return res.status(503).json({ error: "Server is temporarily unavailable." });
  }
  if (!account) {
    return res.status(401).json({ error: "This account is no longer active." });
  }

  req.user = { ...decoded, ...account };
  next();
}

function requireManager(req, res, next) {
  if (req.user.role !== "manager") {
    return res.status(403).json({ error: "Manager access required." });
  }
  next();
}

module.exports = { authenticate, requireManager, currentAccount, forgetUser };

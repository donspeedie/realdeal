function bearerToken(req) {
  const authorization = req.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

async function requireFirebaseUser(admin, req, res) {
  const token = bearerToken(req);
  if (!token) {
    res.status(401).send("Unauthorized");
    return null;
  }

  try {
    return await admin.auth().verifyIdToken(token);
  } catch (error) {
    console.warn("Firebase token verification failed:", error.message);
    res.status(401).send("Unauthorized");
    return null;
  }
}

module.exports = {bearerToken, requireFirebaseUser};

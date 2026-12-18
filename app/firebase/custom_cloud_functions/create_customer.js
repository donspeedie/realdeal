const functions = require("firebase-functions");
const admin = require("firebase-admin");
const {requireFirebaseUser} = require("./firebase_user_auth");

if (admin.apps.length === 0) admin.initializeApp();

const Stripe = require("stripe");
const stripe = new Stripe(functions.config().stripe.secret);

function allow(req, res) {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return true;
  }
  return false;
}

exports.createCustomer = functions
  .region("us-west1")
  .https.onRequest(async (req, res) => {
    if (allow(req, res)) return;
    if (req.method !== "POST") {
      return res.status(405).send("Method not allowed");
    }

    const auth = await requireFirebaseUser(admin, req, res);
    if (!auth) return;

    try {
      // The verified token is the sole owner source. Caller-supplied uid/email
      // values must never select or mutate another private UserData document.
      const uid = auth.uid;
      const email = auth.email || undefined;
      const userRef = admin.firestore().collection("UserData").doc(uid);
      const snap = await userRef.get();
      if (snap.exists && snap.data()?.stripeCustomerId) {
        return res.json({customerId: snap.data().stripeCustomerId});
      }

      const customer = await stripe.customers.create({
        email,
        metadata: {uid},
      });
      await userRef.set({stripeCustomerId: customer.id}, {merge: true});
      return res.json({customerId: customer.id});
    } catch (error) {
      console.error("createCustomer error:", error);
      return res.status(500).send("createCustomer failed");
    }
  });

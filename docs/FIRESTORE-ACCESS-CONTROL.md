# Firestore access control

## Product contract

The approved access contract is:

| Collection | Unauthenticated | Signed-in owner | Other signed-in user | Authorized staff |
|---|---:|---:|---:|---:|
| `UserData/{uid}` | Deny | Read/write own document | Deny | No client exception |
| `savedProperties/{id}` | Deny | Read/write documents whose immutable `userRef` is the caller | Deny | No client exception |
| `dealAlerts/{id}` | Deny | Read shared alerts | Read shared alerts | Read; update status through permitted transitions |

Firebase anonymous authentication creates a signed-in Firebase user, so an
anonymous-auth session may read shared `dealAlerts`. A client with no Firebase
Auth session may not. There is no deliberately public Firestore projection.

## Staff authority

Status authority is the server-issued Firebase custom claim
`realdealStaff: true`. It is checked independently in Firestore rules and the
`updateDealStatus` callable. A `UserData` field, email address, ordinary
Firebase account, false/string claim value, or a different claim such as
`role: "staff"` does not grant access. The default is deny.

This change grants the claim to nobody and adds no client-side claim-management
path. Before rollout, an authorized operator must issue it through a reviewed
Admin SDK procedure for approved staff UIDs. The user then needs a refreshed ID
token before new access is available.

Claim removal also takes effect only after the client receives a token without
the claim. Existing cached ID tokens can remain valid until expiration even if
refresh tokens are revoked; no established per-request revocation check was
found in this repository, and Firestore rules inspect token claims rather than
performing such a check. For immediate containment, deploy a restrictive rule
that disables status writes and disable the callable rather than relying on
claim removal alone.

The supported status graph is unchanged from the pre-existing callable:

- `opportunity` -> `reviewing`
- `reviewing` -> `go` or `pass`
- `pass` -> `opportunity`

Every client-SDK status write must change exactly `status`, `statusUpdatedAt`,
and `statusUpdatedBy`; the timestamp must be the Firestore server time and the
actor must be the authenticated staff UID. Other field additions, removals, and
forged actor/timestamp values are denied. The callable performs its read,
transition validation, and update in one Admin SDK transaction and applies the
same custom-claim check.

## Client query compatibility

Firestore rules are not filters. The Flutter app therefore uses these query
shapes:

- Profile drawer: `UserData.where(FieldPath.documentId, isEqualTo:
  currentUserReference)`. Profile ownership is the document path, never the
  mutable or historical `uid` field.
- Every saved-properties list: `savedProperties.where('userRef', isEqualTo:
  currentUserReference)`; the previously unfiltered mobile list was corrected.
- Shared deal-alert reads need no owner filter but require a Firebase Auth
  session.

Direct `UserData/{currentUid}` gets remain supported. Broad `UserData` and
`savedProperties` queries are intentionally denied. The emulator regression
also seeds a legacy profile whose `uid` field names another user and confirms
that the other user cannot query it.

## Admin SDK assessment

Admin SDK calls bypass Firestore rules, so source paths were reviewed
separately:

| Path | Assessment |
|---|---|
| Root `updateDealStatus` callable | Now requires `realdealStaff: true`, validates the established transition graph in a transaction, and derives actor/time server-side. |
| Root scheduled/manual deal scanner | Server pipeline creates shared alerts. It does not provide a client status-update bypass. |
| Root saved-property recalculation trigger | Event-driven server calculation may update calculation fields after an owner write. It does not change `userRef`. |
| Nested `custom_cloud_functions/createCustomer` | Separately deployable legacy Admin writer now requires a verified bearer ID token and derives `UserData/{uid}` and email only from that token, never request-body ownership fields. |
| Nested auth-deletion trigger | Trusted Firebase Auth deletion event deletes that UID's profile and owner-referenced saved properties. |
| Signed Stripe webhook | Signature-verified server path updates the profile selected by its stored Stripe customer ID. |
| Local seed/trigger scripts | Admin credentials bypass rules by design. They are operator-only tooling, were not run here, and must not be exposed as client endpoints. |

The repository has both root `firebase.json` and nested
`app/firebase/firebase.json` configurations with separate function codebases.
Release owners must inventory which codebases are deployed and deploy the
matching reviewed artifacts; updating only one configuration is not proof that
every deployed Admin path is closed.

### Residual billing-integrity finding

This privacy/access-contract change does not make billing fields server-owned.
Owners can still write `stripeCustomerId`, `tokens`, and `checkoutCompleted` in
their own `UserData` document. The legacy signed Stripe webhook selects a user
by `stripeCustomerId` and increments tokens on each delivered completion event,
without an idempotency guard visible in source. That creates separate
server-owned-field, customer-binding, and webhook-replay risks. They require a
dedicated billing-integrity remediation and migration plan; broadening this PR
to change payment behavior would exceed the approved S04 contract scope.

## Synthetic verification

Install lifecycle scripts are disabled for the test install:

```powershell
cd functions
npm ci --ignore-scripts
npm run test:firestore-rules
npm test
npm run lint
```

The Firestore emulator suite uses only synthetic users/documents and covers
unauthenticated, anonymous-auth, owner, other-user, and staff contexts; get,
list/query, create, update, and delete; forged/deleted ownership; legacy
mismatched profile fields; actor/time spoofing; added/deleted fields; batches,
transactions, and absent/false/string/removed claims. The callable and legacy
Admin authorization tests use local mocks only.

No test or implementation step queries a live database, uses production
Firebase, or reads credentials, environment files, real properties, deal
terms, financials, or CRM records.

## Release and rollback gates

This repository change is source-only. It does not deploy functions, publish
rules, provision claims, or run production checks.

Before release:

1. Identify approved staff and issue `realdealStaff: true` through the
   authorized server-side process. Confirm a refreshed synthetic staff token
   contains boolean `true` and ordinary/anonymous tokens do not.
2. Confirm the deployed root and nested Firebase codebases, then deploy the
   reviewed function artifacts and rules through the normal owner-controlled
   pipeline.
3. Compare the deployed rules artifact to the reviewed file and perform only
   approved synthetic runtime checks for owner isolation, shared signed-in
   reads, and staff/non-staff status changes.
4. Track source fixed, reviewed, merged, deployed, and runtime verified as
   separate states.

If rollout fails, pause profile/saved-property functionality or use a known
restrictive ruleset. Never restore blanket public saved-property reads or
all-authenticated status writes. Immediate status containment requires rules
and callable disablement; claim removal alone is not immediate revocation.

# GraphQL API

A read-only GraphQL API for querying the authenticated user's profile and transactions. It is served by Apollo Server 4 and mounted on the Express app in `apollo.js`. The REST API is documented in Swagger/OpenAPI (see `GET /api/versions` and the public spec endpoint); this document covers only the GraphQL surface.

## Endpoint

| Method | Path       | Content-Type       |
| ------ | ---------- | ------------------ |
| POST   | `/graphql` | `application/json` |

Request body: `{ "query": "...", "variables": { ... }, "operationName": "..." }`

Request bodies are limited to 10 MB.

## Authentication

Send the same JWT used by the REST API:

```
Authorization: Bearer <token>
```

The token is verified and the matching user row is loaded into the resolver context. An missing or invalid token is not an HTTP error. The request proceeds with an unauthenticated context, and protected fields return an error (`Not authenticated`).

## Schema overview

```graphql
type User {
  id: ID!
  email: String!
  tag: String
  address: String
  kyc_status: String
  role: String
  photo: String
  is_verified: Boolean
  last_login: String
  created_at: String
  updated_at: String
  two_factor_enabled: Boolean
  currency_preference: String
}

type Transaction {
  id: ID!
  user_id: ID!
  token_id: ID
  chain_id: ID
  reference: String
  type: String!
  status: String!
  tx_hash: String
  usd_value: String
  amount: String!
  from_address: String
  to_address: String
  description: String
  extra: String
  created_at: String
  updated_at: String
  notes: String
  user_email: String
  user_tag: String
  explorer_link: String
}

type Query {
  me: User
  myTransactions(limit: Int, offset: Int): [Transaction]
  transaction(id: ID!): Transaction
}
```

Source of truth: `schema.js`. Timestamps and monetary amounts are returned as `String`.

### Query fields

| Field                          | Auth required | Access rule                                                                          |
| ------------------------------ | ------------- | ------------------------------------------------------------------------------------ |
| `me`                           | Yes           | Returns the authenticated user.                                                      |
| `myTransactions(limit, offset)` | Yes           | Returns the caller's transactions. `limit` defaults to `10`, `offset` to `0`.         |
| `transaction(id)`              | Yes           | Returns one transaction. Allowed for its owner, or for users with role `admin` or `superadmin`. |

## Example queries

Current user:

```graphql
query Me {
  me {
    id
    email
    tag
    kyc_status
    two_factor_enabled
  }
}
```

Recent transactions with pagination:

```graphql
query MyTransactions($limit: Int, $offset: Int) {
  myTransactions(limit: $limit, offset: $offset) {
    id
    type
    status
    amount
    usd_value
    tx_hash
    created_at
  }
}
```

Variables: `{ "limit": 20, "offset": 0 }`

Single transaction:

```graphql
query Transaction($id: ID!) {
  transaction(id: $id) {
    id
    status
    amount
    from_address
    to_address
    explorer_link
  }
}
```

Example curl:

```bash
curl -X POST "$API_BASE/graphql" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  --data '{"query":"query { me { id email } }"}'
```

## Errors

Errors are returned in the standard GraphQL `errors` array with HTTP `200`. Messages produced by this API:

| Message                              | Cause                                                             |
| ------------------------------------ | ----------------------------------------------------------------- |
| `Not authenticated`                  | Missing or invalid bearer token on a protected field.             |
| `Transaction not found`              | No transaction with that `id`.                                    |
| `Not authorized to view this transaction` | Caller is neither the owner nor an admin/superadmin.         |
| `Query depth N exceeds maximum allowed depth: 7` | Query nests deeper than 7 levels.                    |
| `Query is too complex: N. Maximum allowed complexity: 100` | Query selects more than 100 fields.        |

HTTP `429` with body `{ "error": "Too many requests" }` is returned when the rate limit is exceeded (see below).

## Introspection

Introspection is enabled when `NODE_ENV` is anything other than `production`, and disabled in production. In production, `__schema` and `__type` queries are rejected. Use this document or `schema.js` as the reference for consumers there.

## Query limits

Enforced in `apollo.js` before execution:

| Limit      | Value | Notes                                                                 |
| ---------- | ----- | --------------------------------------------------------------------- |
| Depth      | 7     | Maximum nesting of selection sets across all operations in a document. |
| Complexity | 100   | Total number of field selections in the document (a simple count, not weighted). |
| Body size  | 10 MB | Enforced by `express.json`.                                           |

Limits apply to the whole document, so aliases and repeated fields count toward complexity.

## Rate limiting

GraphQL requests are subject to two limits:

1. **Per-IP GraphQL limit**: 100 requests per 60 seconds, per client IP. Exceeding it returns `429 {"error":"Too many requests"}`. The counter is held in memory, so each server instance keeps its own count. A rate limit shared across instances needs a Redis-backed store.
2. **Global API limit**: the app-wide limiter in `app.js` (1000 requests per hour) also applies to `/graphql`.

Batched requests count as one request per HTTP call. Limits are not per-user, so authenticated clients behind a shared NAT share the same budget.

## Development

- Schema: `schema.js`
- Resolvers: `resolvers.js`
- Server setup, limits, and context: `apollo.js`
- Tests: `backend/tests/graphql.test.js`

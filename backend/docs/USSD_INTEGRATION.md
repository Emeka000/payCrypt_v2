# USSD Integration for Tagged

## Overview
USSD (Unstructured Supplementary Service Data) integration allows users to send crypto payments using feature phones without internet access. Users dial a shortcode like `*123*456#` to access Tagged services.

## Features
- ✅ Send money to @tags via USSD
- ✅ Check account balance
- ✅ View transaction history
- ✅ Display user's @tag
- ✅ Works on any phone (no smartphone needed)
- ✅ No internet connection required

## How It Works

### User Flow
1. User dials USSD code: `*123*456#`
2. Menu appears:
   ```
   Welcome to Tagged
   1. Send Money
   2. Check Balance
   3. Transaction History
   4. My @Tag
   ```
3. User selects option by pressing number
4. Follows prompts to complete action

### Example: Sending Money
```
*123*456#
> 1 (Send Money)
> @john (Recipient)
> 5000 (Amount in NGN)
> 1 (Confirm)
> "Payment successful! Sent 5000 NGN to @john"
```

### Menu Tree

The gateway sends the full selection path in `text`, with each input joined by `*`. The service derives the current menu from that path (`text.split('*')`).

```
Main menu (text = "")
├── 1  Send Money
│   ├── 1*<recipient>            → CON Enter amount (NGN)
│   │   └── 1*<recipient>*<amt>  → CON Send <amt> NGN to <recipient>?  1. Confirm  2. Cancel
│   │       ├── ...*1            → END Payment successful!  (payment created, Ref returned)
│   │       └── ...*<other>      → END Error: Transaction cancelled
├── 2  Check Balance             → END Your Balances: ...  (or "END No balances found")
├── 3  Transaction History       → END Recent Transactions: ...  (last 5; or "END No transactions found")
└── 4  My @Tag                   → END Your Tagged @tag: ...
any other first input            → END Error: Invalid option
```

### Session Flow and Transitions

| Input (`text`) | Condition | Response | Session |
|---|---|---|---|
| `""` | — | `CON` main menu | continues |
| `1` | — | `CON Enter recipient @tag` | continues |
| `1*<tag>` | tag starts with `@` | `CON Enter amount (NGN)` | continues |
| `1*<tag>` | tag does not start with `@` | `END Error: Tag must start with @` | ends |
| `1*<tag>*<amt>` | amount is a number > 0 | `CON Send <amt> NGN to <tag>?` | continues |
| `1*<tag>*<amt>` | amount is NaN or <= 0 | `END Error: Invalid amount` | ends |
| `1*<tag>*<amt>*1` | sender phone matches a user | payment created, `END Payment successful!` | ends, session cleared |
| `1*<tag>*<amt>*1` | no user for phone | `END Error: User not found. Register at taggedpay.xyz` | ends |
| `1*<tag>*<amt>*1` | payment service rejects | `END Error: <service message>` | ends |
| `1*<tag>*<amt>*<other>` | — | `END Error: Transaction cancelled` | ends |
| `1*...` with 5+ segments | — | `END Error: Invalid input` | ends |
| `2`, `2*...` | user found / not found | `END Your Balances: ...` / `END Error: User not found` | ends |
| `3`, `3*...` | user found / not found | `END Recent Transactions: ...` / `END Error: User not found` | ends |
| `4`, `4*...` | user found / not found | `END Your Tagged @tag: ...` / `END Error: User not found` | ends |
| anything else | — | `END Error: Invalid option` | ends |

Notes:
- Every error response is prefixed with `END Error: ` and ends the session. There is no retry-within-session.
- Options 2–4 ignore any input after the option digit and end immediately.
- Sessions are not persisted. See **Session State** below.

### Session State

`UssdService` keeps sessions in an in-memory `Map` keyed by the gateway `sessionId`.

- The confirm step (`1*<tag>*<amt>*1`) reads `recipientTag` and `amount` from the session created during the earlier amount step. If the process restarts, or the next request lands on a different instance, those values are missing and the confirm step will fail. Run a single instance, or move session state to a shared store (e.g. Redis), before scaling out.
- A session is removed only after a successful payment (`clearSession`) or by `cleanupExpiredSessions()`. Abandoned sessions stay in memory until that cleanup runs, and it is not scheduled anywhere in the codebase yet (see **Setup, step 5**).

## Technical Architecture

### Components
1. **UssdService** (`services/UssdService.js`) - Menu logic, session map, payment initiation
2. **ussdController** (`controllers/ussdController.js`) - HTTP handler; returns plain text
3. **Routes** (`routes/ussd.js`) - Mounted at `/api/ussd`
4. **USSD Gateway** - Telecom provider integration (Africa's Talking, Twilio, etc.)

### Request Format (from Gateway)

The callback is a `POST` with form-encoded or JSON fields. The body parser accepts both (see `middleware/payloadLimits.js`). Africa's Talking sends form-encoded fields:

```
sessionId=ATUid_abc123&serviceCode=*123*456#&phoneNumber=+2348012345678&text=1*@john*5000*1
```

| Field | Required | Description |
|---|---|---|
| `sessionId` | yes (400 if missing) | Gateway session ID |
| `phoneNumber` | yes (400 if missing) | Caller MSISDN. Matched against `users.phone` after stripping non-digits |
| `serviceCode` | no | Dialed shortcode. Not read by the service |
| `text` | no (defaults to `""`) | Concatenated selections, `*`-separated |

### Response Format

The response is `text/plain`, with no JSON wrapper. The whole body is the message:

```
CON <message>  // Session continues; gateway shows input prompt
END <message>  // Session ends; gateway closes the menu
```

Errors inside the service return `END Error: ...`. Unexpected exceptions in the controller return `END Service temporarily unavailable. Please try again.` with HTTP 200, so the gateway always receives a valid USSD reply. Missing `sessionId` or `phoneNumber` returns HTTP 400 with a JSON error body.

## Setup Instructions

### 1. Run Migration
```bash
cd backend
npm run migrate
```

### 2. Update User Phone Numbers
Users must have phone numbers linked to their accounts:
```sql
UPDATE users SET phone = '+2348012345678' WHERE email = 'user@example.com';
```

### 3. Configure USSD Gateway

#### Option A: Africa's Talking (Recommended for Africa)
1. Sign up at https://africastalking.com
2. Create USSD service code
3. Set callback URL: `https://yourdomain.com/api/ussd/callback`
4. Add credentials to `.env`:
```env
USSD_PROVIDER=africastalking
AFRICASTALKING_API_KEY=your_api_key
AFRICASTALKING_USERNAME=your_username
```

#### Option B: Twilio
1. Sign up at https://twilio.com
2. Purchase phone number with USSD capability
3. Set webhook URL: `https://yourdomain.com/api/ussd/callback`
4. Add credentials to `.env`:
```env
USSD_PROVIDER=twilio
TWILIO_ACCOUNT_SID=your_sid
TWILIO_AUTH_TOKEN=your_token
```

### 4. Routes
No manual registration needed. `routes/index.js` already mounts the USSD router at `/api/ussd` (ESM syntax, so the `require` form shown in older notes does not apply).

### 5. Session Cleanup (not wired yet)
`UssdService.cleanupExpiredSessions()` exists, but nothing calls it. `workers.js` does not schedule it. Until it is wired up, abandoned sessions accumulate in memory. A minimal fix is a `setInterval` in `workers.js` that calls it every 5 minutes, and the same change should be made in the same PR that adds shared session storage.

### 6. Environment Variables
Copy `backend/.env.ussd.example` into your `.env` and fill in the provider values. Note that no code reads these variables yet; the comments in that file say so.

## API Endpoints

### POST /api/ussd/callback
Handles incoming USSD requests from gateway.

**Request Body:**
```json
{
  "sessionId": "string",
  "serviceCode": "string",
  "phoneNumber": "string",
  "text": "string"
}
```

**Response** (`text/plain`, HTTP 200):
```
CON Welcome to Tagged
1. Send Money
2. Check Balance
3. Transaction History
4. My @Tag
```

**Errors:**
- `400` (JSON `{ error: true, message: "Missing required fields" }`) when `sessionId` or `phoneNumber` is missing.

### GET /api/ussd/stats
Returns USSD transaction aggregates from `transactions` where `channel = 'ussd'`: `total_transactions`, `total_volume`, `unique_users`.

Requires a valid bearer token (`authenticate` middleware). **There is no admin role check in code**, even though the Swagger comment says "Admin access required". Treat this as a gap, not a guarantee.

## Testing

### Automated Tests
- `backend/tests/ussd.test.js` - service-level tests
- `backend/tests/ussdCallback.integration.test.js` - HTTP tests for `POST /api/ussd/callback` (plain-text response, 400 on missing fields)

Walk-through of the menu tree above is the reference for expected responses.

### Local Testing with Simulator
Use Africa's Talking simulator:
1. Go to https://simulator.africastalking.com
2. Enter your USSD code
3. Test the flow

### Manual Testing with cURL
Simulates the gateway's form-encoded POST for a full send-money session. Use the same `sessionId` for every step:
```bash
URL=http://localhost:3000/api/ussd/callback
SID=test123
PHONE=+2348012345678

curl -s -X POST "$URL" --data-urlencode "sessionId=$SID" --data-urlencode "serviceCode=*123*456#" --data-urlencode "phoneNumber=$PHONE" --data-urlencode "text="
curl -s -X POST "$URL" --data-urlencode "sessionId=$SID" --data-urlencode "serviceCode=*123*456#" --data-urlencode "phoneNumber=$PHONE" --data-urlencode "text=1*@john"
curl -s -X POST "$URL" --data-urlencode "sessionId=$SID" --data-urlencode "serviceCode=*123*456#" --data-urlencode "phoneNumber=$PHONE" --data-urlencode "text=1*@john*5000"
curl -s -X POST "$URL" --data-urlencode "sessionId=$SID" --data-urlencode "serviceCode=*123*456#" --data-urlencode "phoneNumber=$PHONE" --data-urlencode "text=1*@john*5000*1"
```

Expected: a `CON` main menu, `CON Enter recipient @tag`, `CON Send 5000 NGN to @john?...`, then `END Payment successful!...` (or an `END Error:` line if the test user has no balance or no account for that phone).

## Security Considerations

Status reflects what the code does today, not what is planned.

1. **Phone Verification**: Not enforced. Any caller whose number matches `users.phone` can act on that account. Verify numbers before enabling USSD for a user.
2. **Rate Limiting**: Not implemented for this route. Gateway-level limits only.
3. **Transaction Limits**: `USSD_MAX_DAILY_TRANSACTIONS` and `USSD_MAX_TRANSACTION_AMOUNT` are documented in `.env.ussd.example` but **no code reads them**. Limits are not enforced.
4. **IP Whitelisting**: `USSD_GATEWAY_IPS` is documented but **not enforced**. The callback is public.
5. **PIN Protection**: Not implemented. Consider adding a PIN for high-value transactions.
6. **Error text**: payment-service errors are returned to the caller verbatim (`END Error: <message>`). Check that service messages do not leak internals.

## Supported Countries

### Africa's Talking Coverage
- 🇳🇬 Nigeria
- 🇰🇪 Kenya
- 🇺🇬 Uganda
- 🇹🇿 Tanzania
- 🇷🇼 Rwanda
- 🇿🇦 South Africa
- 🇬🇭 Ghana

## Pricing
- Africa's Talking: ~$0.002 per USSD session
- Twilio: ~$0.005 per USSD session

## Limitations
- Session timeout: 5 minutes is the intended gateway/session window. The server-side cleanup that enforces it is not scheduled (see Setup, step 5).
- Max input length: 182 characters (gateway limit; not validated by the service)
- No rich media (text only)
- Sequential navigation (no back button)
- Single-instance only for send-money confirmation (see Session State)
- Currency is hard-coded to NGN for USSD payments
- Amount parsing uses `parseFloat`, so inputs like `5000abc` are accepted as `5000`

## Future Enhancements
- [ ] Multi-language support (Yoruba, Hausa, Swahili)
- [ ] PIN-based authentication
- [ ] Airtime purchase
- [ ] Bill payments
- [ ] Request money feature
- [ ] Transaction receipts via SMS

## Support
For issues or questions:
- Email: support@taggedpay.xyz
- Docs: https://docs.taggedpay.xyz/ussd

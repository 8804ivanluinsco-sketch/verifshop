# Your Store

## Telegram order approval setup

1. Create a bot with BotFather and copy its token.
2. Start a chat with the bot, or add it to the store group.
3. Copy `.env.example` to `.env` and set:
   - `TELEGRAM_BOT_TOKEN`: the BotFather token.
   - `TELEGRAM_CHAT_ID`: the private chat or group chat ID that receives submissions.
   - `TELEGRAM_ADMIN_IDS`: comma-separated Telegram user IDs authorized to send customer-facing result messages.
   - `TELEGRAM_WEBHOOK_SECRET`: a random secret used to validate Telegram webhook requests.
   - `PUBLIC_APP_URL`: optional public production origin for Telegram review links, such as `https://your-store.vercel.app`.
4. Add the required Telegram variables to the Vercel project's Production Environment Variables. Keep `.env` private.
5. Start the app locally with `node server.js`.

Order, referral, and receipt discount-code messages use Telegram URL buttons that open the review endpoint. Customers poll their review status. The receipt-code result message is received through the Telegram webhook, so that webhook is required for the final order decision and customer message.

Telegram review links use `PUBLIC_APP_URL` when configured, otherwise Vercel's production project URL before falling back to the deployment URL. Keep the production site and review endpoints publicly reachable so staff can open the buttons without signing in to Vercel.

## Separate storefront with this Telegram bot

An independent storefront can keep its own GitHub repository and Vercel project while sending API requests to this project's backend. Set that storefront's `public/api-config.js` to the backend origin (`https://bestfoldermtn.vercel.app`), then set `CORS_ALLOWED_ORIGINS` in this project's Production environment to the storefront's exact origin (for example, `https://mtnmomverifafrica.vercel.app`) and redeploy this backend. This keeps Telegram submission, review status, and webhook processing in one project. The current in-memory review storage is still subject to cold starts and multiple instances.

## Deploying an independent copy with its own bot

For a copy deployed from a separate repository and Vercel project, leave `public/api-config.js` pointing to the same origin (its default is blank). The copy will use its own API deployment and its own Telegram bot. Configure the Telegram variables from `.env.example` in the new Vercel project's Production environment, using the new bot's token, chat ID, and admin IDs, and set a unique webhook secret. Set `PUBLIC_APP_URL` to the copy's public Vercel URL, then register the Telegram webhook using that URL and secret after the first deployment. Do not point the copy at the original site's API if it needs to use a separate bot.

Order item lists appear in a Telegram code block, which staff can tap to copy the full list; the copyable formatting remains after an approval decision.

Customers must enter at least 15 words in an order list. The form shows a three-minute countdown, but preserves the list and allows submission after time expires.

Order, referral, and discount-code review status is held in memory for up to 24 hours. A Vercel function cold start, restart, or additional function instance can lose or fail to see a pending decision. This lightweight approach follows the provided Express example, but it is less reliable than shared persistent storage.

Referral submissions accept 4- or 5-digit numeric codes and send Accept/Decline URL buttons to Telegram for manual review. The customer sees a loading screen while the code is reviewed. Accept continues to the price-offer step; Decline clears the referral code and asks for a new one.

The price-offer step accepts a four-digit discount code issued on a store receipt. It sends Accept/Decline URL buttons to Telegram and waits on a loading screen. If the code is declined, the form clears it so the customer can retry. If the code is accepted, the customer moves to a live result page. Telegram then shows `✕ Decline order` and `✓ Accept order`; selecting either sends a ForceReply prompt. Reply to that prompt with the message the customer should see. The page then displays a large red X or green tick, the final decision, and your message. Customers without a receipt code can continue to the dashboard without submitting one.

Register the Telegram webhook after the Vercel app is publicly reachable by sending a POST request to:

```text
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook
```

Use this JSON request body, replacing the domain and secret:

```json
{
  "url": "https://your-vercel-domain/api/index?action=telegram-webhook",
  "secret_token": "<TELEGRAM_WEBHOOK_SECRET>"
}
```

Review and result-message state is held in memory for up to 24 hours. A Vercel function cold start, restart, or additional function instance can lose or fail to see a pending decision; shared persistent storage is needed for reliable multi-instance production use.

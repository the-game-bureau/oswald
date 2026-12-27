# Checkout and delivery (buy.oswaldsdiary.com)

What happens when someone buys: the buy page sends them to `/buy`, Stripe takes the payment, and they land on a
private page with the PDF, the EPUB, and their code. The same link and code are emailed to them from
jack@oswaldsdiary.com, and a notice with the mailing address (paperback orders) goes to jack@oswaldsdiary.com.
All orders are listed at `/orders`.

Gifts (`gift=1`, same price): the buyer gets a gift link and a card to print, by email and on screen, instead of the
files and code. The link opens a page for the other person with the PDF, the EPUB, and the code, and shows no price or
buyer details.

`worker.js` is one Cloudflare Worker. The book files, orders and keys are never in this public repo.

## Set up (test mode)

The D1 database `oswald-orders` (with the tables in `schema.sql`) and the private R2 bucket `oswald-book-files`
already exist, both created 2026-12-24.

1. **Worker.** Cloudflare > Workers & Pages > Create > Worker, named `oswald-delivery`. Deploy it, choose Edit code,
   replace everything with `worker.js`, and deploy again.
2. **Bindings.** Settings > Bindings: D1 database, name `DB`, database `oswald-orders`. R2 bucket, name `FILES`,
   bucket `oswald-book-files`.
3. **Address.** Settings > Domains & Routes > Add > Custom domain: `buy.oswaldsdiary.com`.
4. **Stand-in files.** R2 > `oswald-book-files` > Upload: `TEST-oswalds-diary.pdf` and `TEST-oswalds-diary.epub`.
5. **Stripe key.** In the Thegamebureau account, in the same test mode or sandbox: Developers > API keys > Create
   restricted key, with only Checkout Sessions set to Write. Save it on the Worker (Settings > Variables and Secrets,
   type Secret) as `STRIPE_KEY`.
6. **Stripe webhook.** Developers > Webhooks > Add destination: `https://buy.oswaldsdiary.com/stripe`, with events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `charge.refunded`. Save its signing
   secret on the Worker as `STRIPE_WEBHOOK_SECRET`.
7. **Email and orders page.** Add the secrets `RESEND_KEY` (a Resend API key) and `ORDERS_PASSWORD` (pick one).

`https://buy.oswaldsdiary.com/status` shows what is in place. To try it, open `/buy?paperback=1` and pay with card
4242 4242 4242 4242, any future date and any CVC.

## Open sales

1. Upload the finished `oswalds-diary.pdf` and `oswalds-diary.epub` to the bucket.
2. Repeat steps 5 and 6 in Stripe's live mode, replacing both secrets. Test orders and codes stop working by themselves.
3. On the buy page set `data-checkout="https://buy.oswaldsdiary.com/buy"` and
   `data-checkout-paperback="https://buy.oswaldsdiary.com/buy?paperback=1"`. The page adds `gift=1` itself.

## Rules in the code

- Prices are `PRICE` and `PAPERBACK` at the top of `worker.js`. They must match the buy page.
- A code's year starts the first time the game uses it (`POST /code`), not when files are downloaded.
- 20 downloads per order (`MAX_DOWNLOADS`), so a link passed around stops working.
- Answers typed at oswaldsdiary.com/answer are checked by `POST /answer` against the private `answers` table,
  and only with a good code, so they stop when the code's year ends. Changing
  an answer or a reply is a change to that table, with no new code. The list is kept in the private repo.
- A full refund in Stripe turns off the download page and the code.
- Paperbacks are not sent to a printer automatically. The notice email and `/orders` have the address.

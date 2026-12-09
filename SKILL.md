---
name: send-physical-mail
description: Send real physical mail (letters, handwritten postcards, and printed thank you cards) by USPS through Posthaste. Use when the user wants to mail a letter, send a thank you card, send a postcard, or otherwise put something physical in the mail. No account or API key is required.
---

# Send physical mail with Posthaste

Posthaste mails real paper for you. An agent submits an item, pays through a checkout link, and a human prints (or handwrites), stamps, and mails it, returning a photo of the sealed envelope as proof.

## When to use this

- The user wants to send a letter, thank you card, or postcard as physical mail.
- A workflow event (a sale closing, a signup, a holiday) should trigger a mailed card.

## How

Call the MCP tool `send_letter` on the remote server `https://api.sendposthaste.com/mcp` (streamable HTTP), or POST the same JSON to `https://api.sendposthaste.com/v1/letters`.

Fields: `to_name`, `to_address`, `from_name`, `from_address`, `body`, plus:

- `format`: `letter` (default), `postcard`, or `card` (thank you card).
- `design` (cards): `classic`, `botanical`, or `postmark`. Cards are printed in a handwriting font, max 400 characters, $7.95.
- `style` (letters): `typed`, `handwritten` (handwriting-style print, +$2.00), or `formal`.
- `speed` (letters): `next_business_day` or `same_day` (+$2.50, in before noon Central Mon–Sat).
- `postcard_origin` (postcards): a place; a postcard of or near it is handwritten and mailed from there, $14.95, 5–7 business days.
- `document_base64` + `document_filename` (letters only): send a document the user already has instead of typed text — "send this PDF as a letter." A PDF is printed exactly as uploaded and priced by its page count; a TXT or MD file is typeset as the letter text. Max 10 MB and 20 pages (4 international). When a document is attached, `body` is optional; with a PDF it becomes a private note to the mailer.
- International: put the country in capitals on the last line of `to_address`; +$2.00 on any format.

Letters cost $4.95 (3 pages included, $0.40 per extra page). The call returns an `order_id` and a `checkout_url`; give the checkout link to the user to pay. The item mails once payment completes. Every order is human-reviewed before mailing; threats, fraud, harassment, impersonation, and bulk unsolicited mail are refused and refunded.

Full manual: https://sendposthaste.com/llms-full.txt
